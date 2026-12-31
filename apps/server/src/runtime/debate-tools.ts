import type { ActorRef } from "@vanr/contract";
import { untrustedSources } from "@vanr/core/memory";
import { schema } from "@vanr/engine/db";
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import { principalOf } from "../agents";
import { agentChannelsSql } from "../channels";
import {
  agentCanSeeDebate,
  canSeeDebate,
  type DebateRow,
  debateById,
  insertPost,
  isAnonymous,
  openDebate,
  speakerKey,
  toDebate,
  toPost,
  visibleDebates,
} from "../debates";
import { synthesisOf } from "../debates/types";
import { postsOf } from "../debates/visibility";
import { HttpError } from "../http";
import { readsSector } from "../routines";
import { defineStored } from "./base-tools";
import { type ToolContext, type ToolDef, ToolInputError } from "./tools";

const { agents, channels, debates, sectors } = schema;
const MAX_SEATS = 8;
const POST_PREVIEW_CHARS = 1500;
const DECISION_PREVIEW_CHARS = 200;
const short = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const self = (ctx: ToolContext): ActorRef => ({ type: "agent", id: ctx.agent.id });
const sectorRef = z.string().trim().min(1).max(80);

async function domain<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (err) {
    if (err instanceof HttpError) throw new ToolInputError(err.message);
    throw err;
  }
}

async function agentIdsByHandle(ctx: ToolContext, handles: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const h of handles) {
    const handle = h.replace(/^@/, "").toLowerCase();
    const [a] = await ctx.deps.db
      .select({ id: agents.id })
      .from(agents)
      .where(
        and(eq(agents.workspaceId, ctx.workspaceId), eq(agents.handle, handle), isNull(agents.archivedAt)),
      );
    if (!a) throw new ToolInputError(`No agent @${handle}`);
    out.push(a.id);
  }
  return [...new Set(out)];
}

async function sectorIdsByRef(ctx: ToolContext, refs: string[]): Promise<string[]> {
  if (!refs.length) return [];
  const { db } = ctx.deps;
  const requesterId = ctx.trigger?.authorId ?? null;
  if (!requesterId) throw new ToolInputError("Naming a sector needs a person's request");
  const active = await db
    .select({ id: sectors.id, name: sectors.name, slug: sectors.slug })
    .from(sectors)
    .where(and(eq(sectors.workspaceId, ctx.workspaceId), isNull(sectors.archivedAt)));
  const out = new Set<string>();
  for (const ref of refs) {
    const wanted = ref.toLowerCase();
    const byId = active.filter((s) => s.id === ref);
    const named = byId.length
      ? byId
      : active.filter((s) => s.slug.toLowerCase() === wanted || s.name.trim().toLowerCase() === wanted);
    const readable: string[] = [];
    for (const sector of named)
      if (await readsSector(db, ctx.workspaceId, requesterId, sector.id)) readable.push(sector.id);
    const [found, ...others] = readable;
    if (!found) throw new ToolInputError(`Sector ${ref} not found`);
    if (others.length) throw new ToolInputError(`More than one sector matches "${ref}"; use its id`);
    out.add(found);
  }
  return [...out];
}

async function sectorLabels(ctx: ToolContext, rows: readonly DebateRow[]) {
  const ids = [...new Set(rows.flatMap((r) => r.sectorIds))];
  const found = ids.length
    ? await ctx.deps.db
        .select({ id: sectors.id, name: sectors.name })
        .from(sectors)
        .where(and(eq(sectors.workspaceId, ctx.workspaceId), inArray(sectors.id, ids)))
    : [];
  const names = new Map(found.map((s) => [s.id, s.name]));
  return (row: DebateRow) =>
    row.sectorIds.map((id) => (names.has(id) ? `${names.get(id)} (${id})` : id)).join(", ");
}

const openDebateTool = defineStored({
  name: "open_debate",
  description:
    "Propose a debate between agents (by @handle), sectors (`sectorIds`: id, slug or name) or both about a goal. Each participant answers blind first; extra challenge rounds (`rounds`, 0 = just vote) run only while they disagree. By default it posts a suggestion the person accepts; use open: true only when the person explicitly asked to start it now.",
  effect: "K1",
  input: z.object({
    title: z.string().trim().min(1).max(200),
    goal: z.string().trim().min(1).max(4000),
    agents: z.array(z.string()).max(MAX_SEATS).optional(),
    sectorIds: z.array(sectorRef).max(MAX_SEATS).optional(),
    rounds: z.number().int().min(0).max(10).optional(),
    open: z.boolean().default(false),
  }),
  async run(ctx, input) {
    const agentIds = await agentIdsByHandle(ctx, input.agents ?? []);
    const sectorIds = await sectorIdsByRef(ctx, input.sectorIds ?? []);
    if (agentIds.length + sectorIds.length === 0)
      throw new ToolInputError("Name at least one agent or sector for the debate");
    if (!input.open) {
      await ctx.postCard(input.title, {
        debateSuggestion: {
          title: input.title,
          goal: input.goal,
          agentIds,
          ...(sectorIds.length ? { sectorIds } : {}),
          state: "pending",
          debateId: null,
        },
      });
      return "Posted the suggestion; the person can open it.";
    }
    if (sectorIds.length && !(await principalOf(ctx.deps.db, ctx.workspaceId)))
      throw new ToolInputError("The workspace has no Principal Agent");
    const untrusted = untrustedSources(ctx.risk).join(", ");
    const debate = await domain(
      openDebate(ctx.deps, {
        workspaceId: ctx.workspaceId,
        title: input.title,
        goal: input.goal,
        agentIds,
        sectorIds,
        roundLimit: input.rounds,
        createdBy: self(ctx),
        requesterUserId: ctx.trigger?.authorId ?? null,
        channelId: ctx.channel.id,
        origin: { kind: "manual", agentId: ctx.agent.id, ...(untrusted ? { untrusted } : {}) },
      }),
    );
    await ctx.postCard(debate.title, { debate: { debateId: debate.id, title: debate.title } });
    return `Opened debate ${debate.id}.`;
  },
});

async function debateFor(ctx: ToolContext, debateId: string) {
  const { db } = ctx.deps;
  const debate = await domain(debateById(db, ctx.workspaceId, debateId));
  if (
    !(await agentCanSeeDebate(db, debate, ctx.agent.id)) ||
    (ctx.trigger && !(await canSeeDebate(db, debate, ctx.trigger.authorId)))
  )
    throw new ToolInputError("Debate not found");
  return debate;
}

function pendingLine(debate: DebateRow): string[] {
  const pending = debate.pendingSpeakers;
  if (debate.status !== "open" || !pending.length) return [];
  return [
    `Pending: ${isAnonymous(debate) ? `${pending.length} speaker(s)` : pending.map(speakerKey).join(", ")}`,
  ];
}

function stallLine(debate: DebateRow): string[] {
  const stall = debate.status === "stalled" ? toDebate(debate).stallInfo : null;
  return stall ? [`Stalled in round ${stall.round}: ${stall.reason}`] : [];
}

function synthesisLines(debate: DebateRow): string[] {
  const said = debate.status === "done" ? synthesisOf(debate)?.structured : null;
  if (!said) return [];
  const list = (label: string, items: readonly string[] = []) =>
    items.length ? [`${label}:`, ...items.map((item) => `- ${item}`)] : [];
  return [
    "",
    "## Synthesis",
    ...(said.decision ? [`Decision: ${said.decision}`] : []),
    ...(said.summary ? [`Summary: ${said.summary}`] : []),
    ...list("Agreements", said.agreements),
    ...list(
      "Disagreements",
      said.disagreements?.map(
        (d) => `${d.point}: ${d.sides.map((s) => `${s.position} (must prove: ${s.mustProve})`).join(" / ")}`,
      ),
    ),
    ...list("Dissent", said.dissent),
    ...list(
      "Items",
      said.items?.map(
        (i) => `${i.step ? `${i.step}. ` : ""}${i.title}${i.owner ? ` (owner: ${i.owner})` : ""}`,
      ),
    ),
  ];
}

const readDebate = defineStored({
  name: "read_debate",
  description:
    "Read a debate: its goal, status, sectors, who is still to speak, what each participant said and, once done, its synthesis.",
  effect: "K0",
  input: z.object({ debateId: z.string().min(1) }),
  async run(ctx, input) {
    const debate = await debateFor(ctx, input.debateId);
    const labels = await sectorLabels(ctx, [debate]);
    const lines = (await postsOf(ctx.deps.db, debate.id))
      .map((p) => toPost(p, debate))
      .map((p) => {
        const who = p.author ? speakerKey(p.author) : `participant ${p.pseudonym ?? "?"}`;
        const answer = p.claimData ? ` [answer: ${p.claimData.answer}]` : "";
        return `[round ${p.round}] ${who}${answer}: ${short(p.body, POST_PREVIEW_CHARS)}`;
      });
    const head = [
      `# ${debate.title} (${debate.status}, round ${debate.round}/${debate.roundLimit})`,
      `Goal: ${debate.goal}`,
      ...(debate.sectorIds.length ? [`Sectors: ${labels(debate)}`] : []),
      ...pendingLine(debate),
      ...stallLine(debate),
      ...synthesisLines(debate),
    ];
    return `${head.join("\n")}\n\n${lines.join("\n\n") || "(no posts yet)"}`;
  },
});

const listDebates = defineStored({
  name: "list_debates",
  description:
    "List the debates you can see, newest activity first; filter by status or by sector (id, slug or name). Read one with read_debate.",
  effect: "K0",
  input: z.object({
    status: z.enum(["open", "stalled", "done", "canceled"]).optional(),
    sectorId: sectorRef.optional(),
    limit: z.number().int().min(1).max(50).default(20),
  }),
  async run(ctx, input) {
    const { db } = ctx.deps;
    const [sectorId] = await sectorIdsByRef(ctx, input.sectorId ? [input.sectorId] : []);
    const agentChannels = db
      .select({ id: channels.id })
      .from(channels)
      .where(
        and(
          eq(channels.workspaceId, ctx.workspaceId),
          or(
            and(eq(channels.kind, "channel"), eq(channels.visibility, "public")),
            sql`${channels.id} in ${agentChannelsSql(ctx.agent.id)}`,
          ),
        ),
      );
    const rows = await db
      .select()
      .from(debates)
      .where(
        and(
          eq(debates.workspaceId, ctx.workspaceId),
          ctx.trigger
            ? visibleDebates({ workspaceId: ctx.workspaceId, userId: ctx.trigger.authorId })
            : undefined,
          or(
            isNull(debates.channelId),
            sql`${debates.agentIds} @> ${JSON.stringify([ctx.agent.id])}::jsonb`,
            inArray(debates.channelId, agentChannels),
          ),
          input.status ? eq(debates.status, input.status) : undefined,
          sectorId ? sql`${debates.sectorIds} @> ${JSON.stringify([sectorId])}::jsonb` : undefined,
        ),
      )
      .orderBy(desc(debates.updatedAt), desc(debates.id))
      .limit(input.limit);
    const seen: DebateRow[] = [];
    for (const row of rows) if (await agentCanSeeDebate(db, row, ctx.agent.id)) seen.push(row);
    const labels = await sectorLabels(ctx, seen);
    const lines = seen.map((row) => {
      const decision = row.status === "done" ? synthesisOf(row)?.structured.decision : null;
      return [
        `- ${row.id} "${row.title}": ${row.status}, round ${row.round}/${row.roundLimit}`,
        ...(row.sectorIds.length ? [`sectors: ${labels(row)}`] : []),
        ...(row.status === "done" ? [`concluded ${row.updatedAt.toISOString()}`] : []),
        ...(decision ? [`decision: ${short(decision, DECISION_PREVIEW_CHARS)}`] : []),
      ].join("; ");
    });
    return lines.join("\n") || "No debates found.";
  },
});

const postInDebate = defineStored({
  name: "post_in_debate",
  description:
    "Add a contribution to a debate you are a speaker at, outside the rounds. Not available while the debate runs its blind, anonymous rounds.",
  effect: "K1",
  input: z.object({ debateId: z.string().min(1), body: z.string().trim().min(1).max(20_000) }),
  async run(ctx, input) {
    const debate = await debateFor(ctx, input.debateId);
    if (debate.status === "done" || debate.status === "canceled")
      throw new ToolInputError("This debate is closed");
    if (!debate.agentIds.includes(ctx.agent.id))
      throw new ToolInputError("You are not at this debate's table; ask whoever opened it to add you");
    if (isAnonymous(debate))
      throw new ToolInputError("This debate is in blind rounds; give your position when the round asks you");
    const post = await domain(
      insertPost(ctx.deps, debate, {
        author: self(ctx),
        kind: "free",
        round: debate.round,
        body: input.body,
      }),
    );
    return `Posted in "${debate.title}" (${post.id}).`;
  },
});

export const DEBATE_TOOLS: readonly ToolDef<unknown>[] = [
  openDebateTool,
  readDebate,
  listDebates,
  postInDebate,
];
