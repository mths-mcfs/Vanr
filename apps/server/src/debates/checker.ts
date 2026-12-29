import type { ActorRef } from "@vanr/contract";
import { CHECKS_FORMAT, parseChecks } from "@vanr/core/debate-protocol";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { PRODUCT } from "@vanr/product";
import { and, asc, eq, isNull, or, sql } from "drizzle-orm";
import type { AgentRow } from "../agents";
import { claim, forget } from "../claims";
import type { AppDeps } from "../context";
import { reindex } from "../search-index";
import { readablePagesSql } from "../wiki/access";
import { callClaimed, recordedSources, recordedTurn, TURN_LEASE_MS } from "./claimed";
import { changeDebate, liveAgents, lockDebate, publishRevealed, revealHidden } from "./crud";
import {
  asData,
  claimLine,
  DATA_RULE,
  debateBlock,
  fitLines,
  NAME_CHARS,
  nameOf,
  OPTION_CHARS,
  PROMPT_TITLE_CHARS,
  type PromptDebate,
  promptNames,
} from "./prompts";
import { checkerIds, type DebatePostRow, type DebateRow, same } from "./types";
import { postsOf, publishPost } from "./visibility";

const { agents, debatePosts, knowledgePages } = schema;

export const CHECKER_SOURCES = 5;
export const CHECKER_SOURCE_CHARS = 1500;

const checkerPagesSql = (row: Pick<DebateRow, "workspaceId">) =>
  readablePagesSql({ workspaceId: row.workspaceId });

const escapeLike = (term: string) => term.replace(/[%_\\]/g, "\\$&");

export function evidenceTerms(positions: readonly Pick<DebatePostRow, "claimData">[], max = 8): string[] {
  const counts = new Map<string, number>();
  for (const p of positions) {
    const claim = p.claimData;
    if (!claim) continue;
    for (const text of [claim.answer, ...claim.evidence])
      for (const word of text.toLowerCase().match(/[\p{L}\p{N}]{5,}/gu) ?? [])
        counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, max)
    .map(([w]) => w);
}

async function checkerSources(deps: AppDeps, row: DebateRow, terms: readonly string[]) {
  if (!terms.length) return [];
  const rows = await deps.db
    .select({ title: knowledgePages.title, body: knowledgePages.body })
    .from(knowledgePages)
    .where(
      and(
        eq(knowledgePages.workspaceId, row.workspaceId),
        isNull(knowledgePages.deletedAt),
        checkerPagesSql(row),
        or(
          ...terms.flatMap((t) => [
            sql`${knowledgePages.title} ilike ${`%${escapeLike(t)}%`}`,
            sql`${knowledgePages.body} ilike ${`%${escapeLike(t)}%`}`,
          ]),
        ),
      ),
    )
    .orderBy(asc(knowledgePages.title))
    .limit(CHECKER_SOURCES);
  return rows.map((r) => ({ title: r.title, excerpt: excerptAround(r.body, terms) }));
}

export function excerptAround(body: string, terms: readonly string[]): string {
  const lower = body.toLowerCase();
  const hits = terms.map((t) => lower.indexOf(t.toLowerCase())).filter((i) => i >= 0);
  const first = hits.length ? Math.min(...hits) : 0;
  const start = Math.max(0, Math.min(first - CHECKER_SOURCE_CHARS / 4, body.length - CHECKER_SOURCE_CHARS));
  return body.slice(start, start + CHECKER_SOURCE_CHARS);
}

export function checkerPrompt(
  agent: Pick<AgentRow, "name">,
  row: PromptDebate,
  part: { pseudonym: string; positions: string; sources: { title: string; excerpt: string }[] },
) {
  const sources = part.sources.length
    ? part.sources
        .map(
          (s) =>
            `<source title="${asData(s.title, PROMPT_TITLE_CHARS)}">\n${asData(s.excerpt, CHECKER_SOURCE_CHARS)}\n</source>`,
        )
        .join("\n\n")
    : "(no matching wiki page)";
  return {
    system:
      `You are ${agent.name}, the checker (participant ${part.pseudonym}) in a structured debate on ${PRODUCT.name}. ` +
      "Check the evidence each participant gave against the sources below. Mark a claim supported only if a " +
      "source backs it, refuted if a source contradicts it, and unverified otherwise. Do not take a side on the " +
      `answer. ${DATA_RULE}\n\n${debateBlock(row)}\n\n# Positions in round ${row.round}\n${part.positions}\n\n` +
      `# Sources (open wiki pages of the workspace)\n${sources}`,
    prompt: CHECKS_FORMAT,
  };
}

const closingUnchecked = (row: DebateRow | null, round: number): row is DebateRow =>
  row?.status === "open" &&
  row.phase !== "concluding" &&
  row.round === round &&
  !row.pendingSpeakers.length &&
  row.checkedRound !== round;

export async function checkRound(deps: AppDeps, seen: DebateRow): Promise<boolean> {
  const stillClosing = (row: DebateRow | null): row is DebateRow => closingUnchecked(row, seen.round);
  const opened = await deps.db.transaction(async (tx) => {
    const row = await lockDebate(tx, seen.id);
    return stillClosing(row) ? revealHidden(tx, deps, row.id) : null;
  });
  if (!opened) return true;
  await publishRevealed(deps, seen, opened);
  const posts = await postsOf(deps.db, seen.id);
  const names = await promptNames(deps, seen, posts);
  const moved = await Promise.allSettled(
    checkerIds(seen).map((id) => checkerTurn(deps, seen, id, posts, names)),
  );
  const failed = moved.find((m) => m.status === "rejected");
  if (failed) throw failed.reason;
  const heldElsewhere = moved.some((m) => m.status === "fulfilled" && !m.value);
  if (heldElsewhere) return false;
  await changeDebate(deps, seen.id, (fresh) => (stillClosing(fresh) ? { checkedRound: seen.round } : null));
  return true;
}

async function checkerTurn(
  deps: AppDeps,
  row: DebateRow,
  agentId: string,
  posts: readonly DebatePostRow[],
  names: Map<string, string>,
): Promise<boolean> {
  const { db } = deps;
  const who: ActorRef = { type: "agent", id: agentId };
  if (posts.some((p) => p.kind === "check" && p.round === row.round && same(p.author, who))) return true;
  const [agent] = await liveAgents(db, [agentId]);
  if (!agent) return true;
  const positions = posts.filter(
    (p) => p.round === row.round && (p.kind === "turn" || p.kind === "speaker") && p.claimData,
  );
  if (!positions.length) return true;
  const key = `debate-check:${row.id}:${row.round}:${agentId}`;
  const got = await claim(db, {
    key,
    workspaceId: row.workspaceId,
    tool: "debate.check",
    leaseMs: TURN_LEASE_MS,
    now: deps.now(),
  });
  if (got === "held") return false;
  let sourceTitles = "done" in got ? recordedSources(got.done) : [];
  const result =
    "done" in got
      ? recordedTurn(got.done)
      : await callClaimed(deps, row, key, got.token, async () => {
          const sources = await checkerSources(deps, row, evidenceTerms(positions));
          sourceTitles = sources.map((x) => x.title);
          const prompt = checkerPrompt(agent, row, {
            pseudonym: row.pseudonyms[agentId] ?? "?",
            positions: fitLines(
              positions.map(
                (p) =>
                  `<position from="${asData(nameOf(names, p), NAME_CHARS)}">\n${claimLine(p.claimData)}${
                    p.claimData?.evidence.length
                      ? `Evidence: ${p.claimData.evidence.map((e) => asData(e, OPTION_CHARS * 3)).join("; ")}\n`
                      : ""
                  }</position>`,
              ),
            ),
            sources,
          });
          return {
            seatId: agent.id,
            record: { sources: sourceTitles },
            complete: (scopes) =>
              deps.runtime.complete({
                agent,
                what: "Debate check",
                ...prompt,
                initiatedBy: row.requesterUserId,
                source: "debate",
                debateId: row.id,
                sourceChannelId: row.channelId,
                scopes,
              }),
          };
        });
  if (!result.ok) return true;
  const { summary, checks } = parseChecks(result.text);
  const done = await deps.db.transaction(async (tx) => {
    const locked = await lockDebate(tx, row.id);
    if (!closingUnchecked(locked, row.round)) return null;
    const [author] = await tx
      .select({ archivedAt: agents.archivedAt })
      .from(agents)
      .where(eq(agents.id, agentId))
      .for("share");
    if (!author || author.archivedAt) return null;
    const [already] = await tx
      .select({ id: debatePosts.id })
      .from(debatePosts)
      .where(
        and(
          eq(debatePosts.debateId, row.id),
          eq(debatePosts.round, row.round),
          eq(debatePosts.kind, "check"),
          sql`${debatePosts.author}->>'id' = ${agentId}`,
        ),
      )
      .limit(1);
    if (already) return null;
    const [post] = await tx
      .insert(debatePosts)
      .values({
        id: newId("dpost"),
        debateId: row.id,
        createdAt: deps.now(),
        author: who,
        kind: "check",
        round: row.round,
        body: summary,
        runId: result.runId,
        meta: { role: "checker", summary, checks, sources: sourceTitles },
      })
      .returning();
    return post ? { debate: locked, post } : null;
  });
  await forget(db, key);
  if (done) {
    await publishPost(deps, done.debate, done.post);
    await reindex(deps, { kind: "debate", id: row.id });
  }
  return true;
}
