import type { MessageMeta } from "@vanr/contract";
import { type Reservation, utf8Bytes } from "@vanr/core/usage";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { utilityModelFor } from "@vanr/engine/models/catalog";
import { ModelError, type ModelProvider } from "@vanr/engine/models/types";
import { and, desc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { type AgentRow, agentNames } from "../agents";
import type { ChannelRow } from "../channels";
import { toDraft } from "../drafts";
import { log } from "../logger";
import type { MessageRow } from "../messages";
import { utilityPayer } from "../models";
import { releasing } from "./budget";
import {
  ACTIVE_STATUSES,
  ask,
  type Live,
  progressOf,
  type RuntimeHost,
  requesterOf,
  type TerminalRunWrite,
  throwIfRunTerminal,
} from "./state";
import {
  TRIAGE_ATTEMPTS,
  TRIAGE_CONTEXT,
  TRIAGE_MAX_TOKENS,
  TRIAGE_MODEL,
  TRIAGE_SYSTEM,
  TRIAGE_TIMEOUT_MS,
  triagePrompt,
  triageVerdict,
} from "./triage";

const { agentDrafts, assignments, channelMemberships, messages, runs, users } = schema;

export async function draftTarget(
  host: RuntimeHost,
  agent: AgentRow,
  channel: ChannelRow,
  trigger: MessageRow,
  threadId: string | null,
): Promise<string | null> {
  if (channel.kind !== "channel" || channel.visibility !== "public") return null;
  const requester = requesterOf(trigger);
  if (!requester) return null;
  if (threadId) {
    const [work] = await host.deps.db
      .select({ id: assignments.id })
      .from(assignments)
      .where(eq(assignments.threadId, threadId));
    if (work) return null;
  }
  const [member] = await host.deps.db
    .select({ on: channelMemberships.draftFirst })
    .from(channelMemberships)
    .where(
      and(
        eq(channelMemberships.channelId, channel.id),
        eq(channelMemberships.memberType, "agent"),
        eq(channelMemberships.memberId, agent.id),
      ),
    );
  return member?.on ? requester : null;
}

export async function saveDraft(
  host: RuntimeHost,
  live: Live,
  forUserId: string,
  body: string,
  meta: MessageMeta,
  terminalRun?: TerminalRunWrite,
  onCommitted?: () => void,
): Promise<void> {
  const draftId = newId("drf");
  if (terminalRun) progressOf(live).terminalDraftIds.add(draftId);
  const row = terminalRun
    ? await host.deps.db.transaction(async (tx) => {
        if (terminalRun.status !== "done") {
          await throwIfRunTerminal(tx, live.runId, true);
        }
        const [inserted] = await tx
          .insert(agentDrafts)
          .values({
            id: draftId,
            workspaceId: live.workspaceId,
            channelId: live.channel.id,
            threadId: live.threadId,
            agentId: live.agent.id,
            runId: live.runId,
            forUserId,
            body,
            meta,
            createdAt: host.deps.now(),
          })
          .returning();
        const updated = await tx
          .update(runs)
          .set({
            status: terminalRun.status,
            finishedAt: host.deps.now(),
            error: terminalRun.error ?? null,
            errorCode: terminalRun.errorCode ?? null,
            finalMessageId: null,
            ...(terminalRun.wouldDo !== undefined ? { wouldDo: terminalRun.wouldDo } : {}),
          })
          .where(and(eq(runs.id, live.runId), inArray(runs.status, [...ACTIVE_STATUSES])))
          .returning({ id: runs.id });
        if (updated.length === 0) {
          await throwIfRunTerminal(tx, live.runId);
          throw new Error(`run ${live.runId} was not active during terminal draft commit`);
        }
        return inserted ?? null;
      })
    : ((
        await host.deps.db
          .insert(agentDrafts)
          .values({
            id: draftId,
            workspaceId: live.workspaceId,
            channelId: live.channel.id,
            threadId: live.threadId,
            agentId: live.agent.id,
            runId: live.runId,
            forUserId,
            body,
            meta,
            createdAt: host.deps.now(),
          })
          .returning()
      )[0] ?? null);
  if (terminalRun) onCommitted?.();
  if (row) {
    progressOf(live).publishedDraftIds.add(row.id);
    host.deps.hub.toUser(
      live.workspaceId,
      forUserId,
      { type: "draft.created", draft: toDraft(row) },
      { channelId: live.channel.id },
    );
  }
}

export async function triageMessage(
  host: RuntimeHost,
  agent: AgentRow,
  row: MessageRow,
  channel: ChannelRow,
): Promise<"reply" | "skip" | "drop"> {
  const [seen] = await host.current([row]);
  if (!seen) return "drop";
  const reply = await host.classify(agent, seen, channel);
  const [after] = await host.current([seen]);
  if (!after) return "drop";
  if (after.body !== seen.body) return "reply";
  return reply ? "reply" : "skip";
}

async function triageInput(
  host: RuntimeHost,
  agent: AgentRow,
  row: MessageRow,
  channel: ChannelRow,
): Promise<string | null> {
  const { db } = host.deps;
  const where = row.threadId
    ? and(
        eq(messages.channelId, channel.id),
        or(eq(messages.threadId, row.threadId), eq(messages.id, row.threadId)),
      )
    : and(eq(messages.channelId, channel.id), isNull(messages.threadId));
  const recent = (
    await db
      .select({
        id: messages.id,
        authorKind: messages.authorKind,
        authorId: messages.authorId,
        body: messages.body,
      })
      .from(messages)
      .where(
        and(
          where,
          isNull(messages.deletedAt),
          sql`${messages.meta} -> 'retracted' is null`,
          lte(messages.createdAt, row.createdAt),
        ),
      )
      .orderBy(desc(messages.createdAt), desc(messages.id))
      .limit(TRIAGE_CONTEXT + 1)
  )
    .filter((m) => m.id !== row.id)
    .slice(0, TRIAGE_CONTEXT)
    .reverse();
  const handles = await agentNames(
    db,
    recent.filter((m) => m.authorKind === "agent").map((m) => m.authorId),
  );
  const people = [
    ...new Set([...recent.filter((m) => m.authorKind === "person").map((m) => m.authorId), row.authorId]),
  ];
  const names = new Map(
    (await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, people))).map(
      (u) => [u.id, u.name],
    ),
  );
  const live = new Map(
    (
      await db
        .select({ id: messages.id, body: messages.body })
        .from(messages)
        .where(
          and(
            inArray(messages.id, [row.id, ...recent.map((m) => m.id)]),
            isNull(messages.deletedAt),
            sql`${messages.meta} -> 'retracted' is null`,
          ),
        )
    ).map((m) => [m.id, m.body]),
  );
  if (live.get(row.id) !== row.body) return null;
  const who = (m: { authorKind: string; authorId: string }) =>
    m.authorKind === "agent"
      ? `@${handles.get(m.authorId)?.handle ?? "agent"}`
      : (names.get(m.authorId) ?? "person");
  return triagePrompt(
    { name: agent.name, handle: agent.handle, role: agent.role, instructions: agent.instructions },
    recent.flatMap((m) => {
      const body = live.get(m.id);
      return body === undefined ? [] : [{ who: who(m), body }];
    }),
    { who: who({ authorKind: "person", authorId: row.authorId }), body: row.body },
  );
}

export async function classify(
  host: RuntimeHost,
  agent: AgentRow,
  row: MessageRow,
  channel: ChannelRow,
): Promise<boolean> {
  for (let attempt = 1; ; attempt++) {
    const prompt = await triageInput(host, agent, row, channel);
    if (prompt === null) return true;
    const provider = await host.opts.providerFor(await utilityPayer(host.deps.db, agent));
    if ("error" in provider) return true;
    const held = await host.reserveCall({
      agent,
      model: utilityModelFor(provider, TRIAGE_MODEL),
      priceBook: provider.priceBook,
      channelId: channel.id,
      promptBytes: utf8Bytes(TRIAGE_SYSTEM) + utf8Bytes(prompt),
      maxTokens: TRIAGE_MAX_TOKENS,
    });
    if (!held.ok) return true;
    const again = await releasing(host, held.reservation, () => triageInput(host, agent, row, channel));
    if (again !== prompt) {
      await host.deps.ledger.release(held.reservation);
      if (again === null || attempt >= TRIAGE_ATTEMPTS) return true;
      continue;
    }
    const verdict = await triageCall(host, agent, row, channel, provider, held.reservation, prompt);
    if (verdict !== "retry") return verdict;
    if (attempt >= TRIAGE_ATTEMPTS) return true;
  }
}

async function triageCall(
  host: RuntimeHost,
  agent: AgentRow,
  row: MessageRow,
  channel: ChannelRow,
  provider: ModelProvider,
  reservation: Reservation,
  prompt: string,
): Promise<boolean | "retry"> {
  const model = utilityModelFor(provider, TRIAGE_MODEL);
  let answer: Awaited<ReturnType<typeof ask>>;
  try {
    answer = await ask(provider, {
      model,
      system: TRIAGE_SYSTEM,
      messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
      tools: [],
      maxTokens: TRIAGE_MAX_TOKENS,
      signal: AbortSignal.timeout(TRIAGE_TIMEOUT_MS),
      retries: 0,
    });
  } catch (err) {
    await host.deps.ledger.release(reservation);
    log.warn("triage.failed", { agentId: agent.id, err: String(err) });
    const transient = err instanceof ModelError && (err.code === "network" || err.code === "overloaded");
    return transient ? "retry" : true;
  }
  const at = host.deps.now();
  await host.deps.ledger.settle(reservation, {
    workspaceId: agent.workspaceId,
    agentId: agent.id,
    userId: row.authorId,
    runId: null,
    channelId: channel.id,
    source: "triage",
    model,
    usage: answer.usage,
    keySource: provider.keySource,
    priceBook: provider.priceBook,
    at,
  });
  if (answer.failed) log.warn("triage.failed", { agentId: agent.id, err: String(answer.failed) });
  return answer.failed !== null || triageVerdict(answer.text) === "reply";
}
