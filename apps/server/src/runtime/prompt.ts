import { schema } from "@vanr/engine/db";
import type { ModelMessage } from "@vanr/engine/models/types";
import { PRODUCT } from "@vanr/product";
import { and, asc, desc, eq, inArray, isNotNull, isNull, lte, or } from "drizzle-orm";
import { agentNames, workspaceBudgetDefaults } from "../agents";
import { assignmentPrompt } from "../assignments/tools";
import { untakenRequests } from "../issue-sessions";
import { memoryPrompt } from "../memory/agent-memory";
import { inMainFeed, type MessageRow, shownBody } from "../messages";
import { pluginProvisionedSkillIds } from "../plugins/skills";
import { type CompactionEntry, HISTORY_FETCH_LIMIT } from "./compaction";
import { type Live, ownSpeech, type RuntimeHost, requesterOf, speakerText } from "./state";

const { members, messages, skillGrants, skills, users } = schema;

export async function personName(host: RuntimeHost, live: Live): Promise<string> {
  const [row] = await host.deps.db
    .select({ name: users.name })
    .from(users)
    .where(eq(users.id, live.trigger.authorId));
  return row?.name ?? "";
}

function noteUntrusted(live: Live, row: MessageRow): void {
  const source = row.meta.untrusted;
  if (typeof source === "string" && source) live.risk.raise({ flag: "A", source });
}

export async function asModelMessage(host: RuntimeHost, live: Live, row: MessageRow): Promise<ModelMessage> {
  noteUntrusted(live, row);
  if (ownSpeech(live, row)) return { role: "assistant", content: [{ type: "text", text: row.body }] };
  const names = await authorNames(host, live.workspaceId, [row]);
  return { role: "user", content: [{ type: "text", text: speakerText(names, row, row.body) }] };
}

async function authorNames(
  host: RuntimeHost,
  workspaceId: string,
  rows: MessageRow[],
): Promise<Map<string, string>> {
  const { db } = host.deps;
  const people = [...new Set(rows.filter((r) => r.authorKind === "person").map((r) => r.authorId))];
  const agentIds = [...new Set(rows.filter((r) => r.authorKind === "agent").map((r) => r.authorId))];
  const out = new Map<string, string>();
  if (people.length) {
    const ps = await db
      .select({ id: users.id, name: users.name, handle: members.handle })
      .from(members)
      .innerJoin(users, eq(users.id, members.userId))
      .where(and(eq(members.workspaceId, workspaceId), inArray(members.userId, people)));
    for (const p of ps) out.set(p.id, `${p.name} (@${p.handle})`);
  }
  for (const [id, a] of await agentNames(db, agentIds)) out.set(id, `${a.name} (@${a.handle}, agent)`);
  return out;
}

export async function loadHistory(host: RuntimeHost, live: Live): Promise<CompactionEntry[]> {
  const { db } = host.deps;
  const where = live.threadId
    ? and(
        eq(messages.channelId, live.channel.id),
        or(eq(messages.threadId, live.threadId), eq(messages.id, live.threadId)),
      )
    : and(eq(messages.channelId, live.channel.id), inMainFeed);
  const rows = (
    await db
      .select()
      .from(messages)
      .where(and(where, isNull(messages.deletedAt), lte(messages.createdAt, live.trigger.createdAt)))
      .orderBy(desc(messages.createdAt), desc(messages.id))
      .limit(HISTORY_FETCH_LIMIT)
  ).reverse();
  if (!rows.some((r) => r.id === live.trigger.id)) {
    const [gone] = await db
      .select({ id: messages.id })
      .from(messages)
      .where(and(eq(messages.id, live.trigger.id), isNotNull(messages.deletedAt)));
    if (!gone) rows.push(live.trigger);
  }
  const untaken = await untakenRequests(db, rows);
  const names = await authorNames(host, live.workspaceId, rows);
  const out: CompactionEntry[] = [];
  for (const r of rows) {
    if (untaken.has(r.id)) continue;
    noteUntrusted(live, r);
    const untrustedSource =
      typeof r.meta.untrusted === "string" && r.meta.untrusted ? r.meta.untrusted : null;
    const untrustedMeta = untrustedSource ? { untrusted: true, untrustedSources: [untrustedSource] } : {};
    if (ownSpeech(live, r)) {
      if (out.length === 0) continue;
      out.push({
        message: { role: "assistant", content: [{ type: "text", text: shownBody(r) || "(no text)" }] },
        createdAt: r.createdAt,
        sourceMessageId: r.id,
        ...untrustedMeta,
      });
    } else
      out.push({
        message: { role: "user", content: [{ type: "text", text: speakerText(names, r, shownBody(r)) }] },
        createdAt: r.createdAt,
        sourceMessageId: r.id,
        ...untrustedMeta,
      });
  }
  return out;
}

export async function buildSystemPrompt(host: RuntimeHost, live: Live): Promise<string> {
  const { db } = host.deps;
  const { agent, channel } = live;
  const workspace = await workspaceBudgetDefaults(db, live.workspaceId);
  const memory = await memoryPrompt(db, host.deps.now(), {
    workspaceId: live.workspaceId,
    agentId: agent.id,
    personId: requesterOf(live.trigger),
    channelId: channel.id,
  });
  const rawSkillRows = await db
    .select({ id: skills.id, name: skills.name, description: skills.description })
    .from(skills)
    .innerJoin(skillGrants, and(eq(skillGrants.skillId, skills.id), eq(skillGrants.agentId, agent.id)))
    .where(eq(skillGrants.enabled, true))
    .orderBy(asc(skills.name));
  const blockedSkills = agent.isPrimary ? await pluginProvisionedSkillIds(db, live.workspaceId) : null;
  const skillRows = blockedSkills ? rawSkillRows.filter((s) => !blockedSkills.has(s.id)) : rawSkillRows;
  let where = `the channel #${channel.name}`;
  if (channel.kind === "dm") where = `a direct message with ${await personName(host, live)}`;
  const parts = [
    `You are ${agent.name} (@${agent.handle}), an AI agent on ${PRODUCT.name}, the team chat of ${workspace.name}.`,
    agent.role !== "custom" ? `Your role on the team: ${agent.role}.` : "",
    `# Instructions\n${agent.instructions.trim() || "No specific instructions yet. Be helpful and brief."}`,
    workspace.context.trim() ? `# About the company\n${workspace.context.trim()}` : "",
    memory,
    skillRows.length
      ? `# Skills (load one with use_skill before following it)\n${skillRows.map((s) => `- ${s.name}: ${s.description}`).join("\n")}`
      : "",
    `# This conversation\nYou are in ${where}. Messages from people arrive as "Name (@handle): text". ` +
      "Answer in the language of the person, in plain chat style and briefly. " +
      "Use your tools when they help; when there is nothing useful to add, end without text.",
    agent.isPrimary
      ? "# Control plane\n" +
        "You are this workspace's Principal Agent. You have two roles:\n" +
        "1. Workspace control plane: configure and adjust sectors, processes, knowledge Bases, wiki governance, " +
        "decisions, and Desk bridges.\n" +
        "2. Ad-hoc assistant: execute one-off user tasks that do not belong to a sector using workspace tools and " +
        "`spawn_subagents` to run bounded parallel read-only research or analysis across the requester's Wiki pages, " +
        "Drive files, Bases, and skills.\n" +
        "You act only with the authority of the person who asked and show only what they may see: a sector, process, " +
        "page, file, Base, or decision your tools answer as missing stays missing, and you never guess at or reveal " +
        "what is hidden.\n" +
        "Sectors own operational work. You hold no sector operational credentials, connectors, mailboxes, external SQL " +
        "sources, or runners: never say you sent, called, or changed anything outside the workspace yourself; a " +
        "sector's process does that, under the sector's grants.\n" +
        "- Configure and inspect sectors: list_sectors_status, create_sector, update_sector, pause_sector, " +
        "resume_sector, list_sector_grants, manage_sector_grant.\n" +
        "- Build processes: draft with create_process_draft or update_process_draft, dry-run with simulate_process, " +
        "and only after a dry run offer to publish with publish_process.\n" +
        "- Launch processes: trigger_sector_process for one run, coordinate_sector_processes for a durable idempotent batch across permitted sectors.\n" +
        "- Manage knowledge and Desk: create_base, add_base_column, create_base_view, promote_wiki_page, " +
        "list_knowledge_watchers, create_knowledge_watcher, list_desk_bridges, configure_desk_bridge.\n" +
        "- Report and run ad-hoc analysis: summarize_sector_activity for what a sector did; list_decisions and " +
        "get_decision to explain what waits for a person; spawn_subagents to fan out parallel read-only work scoped " +
        "to the requester's workspace access.\n" +
        "These tools answer only in the person's own direct message with you or a thread in it. In a shared channel " +
        "they refuse: ask the person to message you directly."
      : "",
    await assignmentPrompt(host.deps, agent.id, live.threadId),
  ];
  return parts.filter(Boolean).join("\n\n");
}
