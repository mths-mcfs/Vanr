import type { ActorRef, DebateSpeaker } from "@vanr/contract";
import { lensesFor, parsePosition } from "@vanr/core/debate-protocol";
import { claim, forget } from "../claims";
import type { AppDeps } from "../context";
import { sectorIn } from "../sectors";
import { callClaimed, recordedTurn, TURN_LEASE_MS } from "./claimed";
import { answerRound, changeDebate, inQueue, leaveRound, liveAgents } from "./crud";
import {
  challengeContext,
  optionsBlock,
  promptNames,
  sectorPolicies,
  sectorTurnPrompt,
  type TurnParts,
  turnPrompt,
} from "./prompts";
import { type DebatePostRow, type DebateRow, modelSeatIds, roleOf, roundSpeakers, same } from "./types";
import { postsOf } from "./visibility";

export async function agentTurn(deps: AppDeps, row: DebateRow, agentId: string): Promise<boolean> {
  const { db } = deps;
  const who: ActorRef = { type: "agent", id: agentId };
  const [agent] = await liveAgents(db, [agentId]);
  if (!agent) {
    await leaveRound(deps, row, who);
    return true;
  }
  const posts = await postsOf(db, row.id);
  const key = `debate-turn:${row.id}:${row.round}:${agent.id}`;
  const got = await claim(db, {
    key,
    workspaceId: row.workspaceId,
    tool: "debate.turn",
    leaseMs: TURN_LEASE_MS,
    now: deps.now(),
  });
  if (got === "held") return false;
  const role = roleOf(row, who);
  const result =
    "done" in got
      ? recordedTurn(got.done)
      : await callClaimed(deps, row, key, got.token, async () => {
          const names = await promptNames(deps, row, posts);
          return {
            seatId: agent.id,
            complete: async (scopes) =>
              deps.runtime.complete({
                agent,
                what: "Debate turn",
                ...turnPrompt(agent, row, await turnParts(row, posts, names, who)),
                initiatedBy: row.requesterUserId,
                source: "debate",
                debateId: row.id,
                sourceChannelId: row.channelId,
                scopes,
              }),
          };
        });
  if (!(await liveAgents(db, [agentId])).length) {
    await forget(db, key);
    await leaveRound(deps, row, who);
    return true;
  }
  if (!result.ok && result.code !== "budget") {
    const named = agent.name.trim() ? agent.name : null;
    const label = "A participant";
    const reason = (named ? result.error.replaceAll(named, label) : result.error).slice(0, 300);
    await changeDebate(deps, row.id, (fresh) =>
      inQueue(fresh, row.round, who)
        ? { status: "stalled", phase: null, stallInfo: { agentId: agent.id, round: row.round, reason } }
        : null,
    );
    return true;
  }
  if (result.ok) {
    const { argument, position } = parsePosition(result.text, row.options);
    const before = posts.find(
      (p) =>
        p.round === row.round - 1 &&
        p.kind === "turn" &&
        p.author.type === "agent" &&
        p.author.id === agent.id,
    )?.claimData;
    await answerRound(deps, row, who, {
      kind: "turn",
      body: argument || result.text,
      claimData: { ...position, changed: !!before && before.key !== position.key },
      runId: result.runId,
      meta: { role },
    });
    await forget(db, key);
  } else {
    await answerRound(deps, row, who, {
      kind: "out_of_budget",
      body: "",
      meta: { reason: "budget", scope: result.scope ?? "agent" },
    });
  }
  return true;
}

async function turnParts(
  row: DebateRow,
  posts: readonly DebatePostRow[],
  names: Map<string, string>,
  who: DebateSpeaker,
): Promise<TurnParts> {
  const blind = row.round === 0;
  const calibratedStyle = row.style === "calibrated";
  return {
    pseudonym: row.pseudonyms[who.id] ?? "?",
    blind,
    options: optionsBlock(row.options),
    context: blind ? "" : challengeContext(posts, row, row.round, who.id, names),
    role: roleOf(row, who),
    calibrated: calibratedStyle,
    lens:
      calibratedStyle && blind
        ? lensesFor(row.id, modelSeatIds(roundSpeakers(row)), row.pseudonyms)[who.id]
        : undefined,
  };
}

export async function sectorTurn(deps: AppDeps, row: DebateRow, sectorId: string): Promise<boolean> {
  const { db } = deps;
  const who: DebateSpeaker = { type: "sector", id: sectorId };
  const sector = await sectorIn(db, row.workspaceId, sectorId);
  if (!sector || sector.archivedAt) {
    await leaveRound(deps, row, who);
    return true;
  }
  const posts = await postsOf(db, row.id);
  const key = `debate-turn:${row.id}:${row.round}:sector:${sectorId}`;
  const got = await claim(db, {
    key,
    workspaceId: row.workspaceId,
    tool: "debate.turn",
    leaseMs: TURN_LEASE_MS,
    now: deps.now(),
  });
  if (got === "held") return false;
  const role = roleOf(row, who);
  const result =
    "done" in got
      ? recordedTurn(got.done)
      : await callClaimed(deps, row, key, got.token, async () => {
          const names = await promptNames(deps, row, posts);
          const policies = await sectorPolicies(db, row.workspaceId, sectorId);
          const prompt = sectorTurnPrompt(
            { name: sector.name, description: sector.description, policies },
            row,
            await turnParts(row, posts, names, who),
          );
          return {
            seatId: sectorId,
            complete: (scopes) =>
              deps.runtime.completeForSector({
                workspaceId: row.workspaceId,
                sectorId,
                initiatedBy: row.requesterUserId,
                ...prompt,
                what: "Debate turn",
                source: "debate",
                debateId: row.id,
                sourceChannelId: row.channelId,
                scopes,
              }),
          };
        });
  const still = await sectorIn(db, row.workspaceId, sectorId);
  if (!still || still.archivedAt) {
    await forget(db, key);
    await leaveRound(deps, row, who);
    return true;
  }
  if (!result.ok && result.code !== "budget") {
    const named = sector.name.trim() ? sector.name : null;
    const reason = (named ? result.error.replaceAll(named, "A participant") : result.error).slice(0, 300);
    await changeDebate(deps, row.id, (fresh) =>
      inQueue(fresh, row.round, who)
        ? { status: "stalled", phase: null, stallInfo: { agentId: sectorId, round: row.round, reason } }
        : null,
    );
    return true;
  }
  if (result.ok) {
    const { argument, position } = parsePosition(result.text, row.options);
    const before = posts.find(
      (p) => p.round === row.round - 1 && p.kind === "turn" && same(p.author, who),
    )?.claimData;
    await answerRound(deps, row, who, {
      kind: "turn",
      body: argument || result.text,
      claimData: { ...position, changed: !!before && before.key !== position.key },
      runId: result.runId,
      meta: { role },
    });
    await forget(db, key);
  } else {
    await answerRound(deps, row, who, {
      kind: "out_of_budget",
      body: "",
      meta: { reason: "budget", scope: result.scope ?? "sector" },
    });
  }
  return true;
}
