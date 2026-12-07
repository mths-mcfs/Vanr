// The agents' content tools: Drive, wiki, issues, calendar, routines and debates. The agent reads only what it
// sees (the channels it is in, or what belongs to the whole workspace) and, when a person asked, also only what
// they see. What it creates or changes becomes an action that can be undone.
import type { ActorRef, CalendarEvent, IssueStage, RoutineTrigger } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { injectionNotice } from "@vanr/engine/injection";
import { untrustedSources } from "@vanr/engine/memory";
import { localParts } from "@vanr/engine/recurrence";
import { parseSchedulePhrase } from "@vanr/engine/recurrence-text";
import { applyEdits, editFailureMessage } from "@vanr/engine/wiki-edit";
import { and, asc, desc, eq, ilike, inArray, isNull, or } from "drizzle-orm";
import { z } from "zod";
import { agentInWorkspace } from "../agents";
import {
  BUSY_LIMIT,
  busyOf,
  canSeeEvent,
  eventEnd,
  eventFor,
  eventsInRange,
  expand,
  publishEvent,
  recordChange,
  ruleOf,
  timezoneOf,
} from "../calendar";
import { freeImports, googleBusyOf } from "../calendar-google";
import { unreadOutside } from "../calendar-ics";
import { canReadChannel, channelInWorkspace } from "../channels";
import type { WorkspaceMember } from "../context";
import {
  agentCanSeeDebate,
  canSeeDebate,
  debateById,
  insertPost,
  isAnonymous,
  openDebate,
  toPost,
} from "../debates";
import {
  addVersion,
  canSeeFile,
  contentOf,
  createFile,
  fileContentSchema,
  type StructuredContent,
  textOf,
  versionOf,
  visibleFilesSql,
} from "../drive";
import { artifactSpecSchema, generateAndStoreArtifact } from "../drive-artifacts";
import { HttpError } from "../http";
import { allowance, grantsOf } from "../integrations/access";
import { requireInScope, startSession } from "../issue-sessions";
import {
  columnsOf,
  createIssue,
  issueNumberSeenBy,
  notifyComment,
  updateIssue,
  visibleIssuesSql,
} from "../issues";
import { log } from "../logger";
import { notify } from "../notifications";
import { checkAllDay, publishProposals, requireEditor } from "../routes/calendar";
import {
  canSeeRoutine,
  DEFAULT_POLICY,
  insertRoutine,
  isTimed,
  type RoutineRow,
  contentOf as routineContent,
  saveRoutine,
  targetOf,
  triggersOf,
} from "../routines";
import { requireCanTalk } from "../runners/plans";
import { createPage, MAX_BODY, pageBySlug, recordRead, savePage } from "../wiki";
import { audienceWithin, type WikiViewer } from "../wiki-access";
import { annotationsOf, MAX_HUNKS, createProposal as proposeWikiChanges } from "../wiki-annotations";
import { missingTargets } from "../wiki-links";
import { BASE_TOOLS, defineStored } from "./base-tools";
import { CODE_MODE_TOOLS } from "./code-mode/tool";
import { MEMORY_TOOLS } from "./memory-tool";
import { lineDiff, linksIn } from "./preview";
import { BUILTIN_TOOLS, type ToolContext, type ToolDef, ToolInputError } from "./tools";

const {
  boardColumns,
  files,
  issues,
  issueTimeline,
  routines,
  calendarEntries,
  calendarProposals,
  members,
  agents,
  debatePosts,
} = schema;
const short = (s: string, n = 300) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const escapeLike = (s: string) => s.replace(/[%_\\]/g, "\\$&");
export const self = (ctx: ToolContext): ActorRef => ({ type: "agent", id: ctx.agent.id });
const requester = (ctx: ToolContext): ActorRef | null =>
  ctx.trigger ? { type: "person", id: ctx.trigger.authorId } : null;

/** A domain error (404, 409...) becomes a tool error: the model reads it and corrects itself. */
export async function domain<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (err) {
    if (err instanceof HttpError) throw new ToolInputError(err.message);
    throw err;
  }
}

/** The agent and whoever asked (if anyone) see the file. */
export async function visibleFile(ctx: ToolContext, id: string) {
  const { db } = ctx.deps;
  const [row] = await db
    .select()
    .from(files)
    .where(and(eq(files.id, id), eq(files.workspaceId, ctx.workspaceId), isNull(files.deletedAt)));
  const who = requester(ctx);
  if (!row || !(await canSeeFile(db, row, self(ctx))) || (who && !(await canSeeFile(db, row, who))))
    throw new ToolInputError(`File ${id} not found`);
  return row;
}

function render(content: ReturnType<typeof contentOf>): string {
  switch (content.kind) {
    case "document":
      return content.markdown;
    case "table":
      return [content.columns.join(" | "), ...content.rows.map((r) => r.join(" | "))].join("\n");
    case "diff":
      return content.files.map((f) => `--- ${f.path}\n${f.patch}`).join("\n\n");
    case "diagram":
      return content.mermaid;
    case "html":
      return content.html;
    case "file": {
      const file = `file ${content.name}, ${content.contentType}, ${content.size} bytes`;
      if (content.extract === "pending" || content.extract === "working")
        return `(${file}: still being read, try again in a minute)`;
      return `(binary ${file})`;
    }
  }
}

// ---- Drive ----

const listFiles = defineStored({
  name: "list_drive_files",
  description:
    "List files in the workspace's Drive that you and the person asking can see. Optional search by title.",
  effect: "K0",
  input: z.object({
    q: z.string().max(200).optional(),
    kind: z.enum(["document", "table", "diff", "diagram", "html", "file"]).optional(),
  }),
  async run(ctx, input) {
    const who = requester(ctx);
    const rows = await ctx.deps.db
      .select()
      .from(files)
      .where(
        and(
          eq(files.workspaceId, ctx.workspaceId),
          isNull(files.deletedAt),
          visibleFilesSql(self(ctx), ctx.workspaceId),
          who ? visibleFilesSql(who, ctx.workspaceId) : undefined,
          input.q ? ilike(files.title, `%${escapeLike(input.q)}%`) : undefined,
          input.kind ? eq(files.kind, input.kind) : undefined,
        ),
      )
      .orderBy(desc(files.updatedAt))
      .limit(100);
    if (rows.length === 0) return "No files found.";
    return rows
      .slice(0, 30)
      .map(
        (a) =>
          `${a.id} · ${a.kind} · "${a.title}" · v${a.version} · ${a.updatedAt.toISOString().slice(0, 10)}`,
      )
      .join("\n");
  },
});

const readFile = defineStored({
  name: "read_drive_file",
  description: "Read a Drive file (the latest version, or an older one).",
  effect: "K0",
  input: z.object({ fileId: z.string().min(1), version: z.number().int().min(1).optional() }),
  async run(ctx, input) {
    const mask = (s: string) => (ctx.redact ? ctx.redact(s) : s);
    const row = await visibleFile(ctx, input.fileId);
    const v = await domain(versionOf(ctx.deps.db, row, input.version));
    const extracted = textOf(v);
    const rawContent = contentOf(v);
    const extracting =
      rawContent.kind === "file" && (rawContent.extract === "pending" || rawContent.extract === "working");
    if (ctx.pureRead && rawContent.kind === "file" && extracted === null && !extracting) {
      throw new ToolInputError(
        `Cannot read binary file "${mask(row.title)}" (${rawContent.contentType}) in code_run; only text and extracted documents are supported.`,
      );
    }
    // Redact BEFORE `short()` so a secret straddling the 15k-char boundary never leaks fragments.
    const bodyText = mask(extracted ?? render(rawContent));
    const text = `"${mask(row.title)}" (${row.kind}, version ${v.version} of ${row.version})\n\n${short(bodyText, 15_000)}`;
    const notice = injectionNotice("file", text);
    return notice ? `${notice}\n\n${text}` : text;
  },
});

const createFileTool = defineStored({
  name: "create_drive_file",
  description:
    "Create a document, table, diff, diagram (mermaid) or HTML page in the Drive, attached to this conversation.",
  effect: "K1",
  input: z.object({
    title: z.string().trim().min(1).max(200),
    content: fileContentSchema,
    note: z.string().max(300).optional(),
  }),
  async run(ctx, input) {
    const { row } = await domain(
      createFile(ctx.deps, {
        workspaceId: ctx.workspaceId,
        title: input.title,
        author: self(ctx),
        content: input.content,
        channelId: ctx.channel.id,
        threadId: ctx.threadId,
        note: input.note ?? null,
      }),
    );
    await ctx.recordAction({
      kind: "file_created",
      target: { type: "file", id: row.id, title: row.title },
    });
    return `Created ${row.kind} "${row.title}" (${row.id}).`;
  },
});

const updateFileTool = defineStored({
  name: "update_drive_file",
  description:
    "Save a new version of a Drive document (same kind). Read it first; pass the version you read as parentVersion.",
  effect: "K1",
  input: z.object({
    fileId: z.string().min(1),
    content: fileContentSchema,
    parentVersion: z.number().int().min(1),
    note: z.string().max(300).optional(),
    title: z.string().trim().min(1).max(200).optional(),
  }),
  // The preview shows the diff against the version read; the hash pins the version, so a change in between is rejected.
  async plan(ctx, input) {
    const row = await visibleFile(ctx, input.fileId);
    const before = render(contentOf(await versionOf(ctx.deps.db, row)));
    const after = render(input.content);
    return {
      payload: { ...input, fileId: row.id, version: row.version },
      preview: {
        title: `Update "${input.title ?? row.title}"`,
        body: after,
        links: linksIn(after),
        diff: lineDiff(before, after),
      },
      card: { params: { title: row.title } },
    };
  },
  async run(ctx, input) {
    const row = await visibleFile(ctx, input.fileId);
    const saved = await domain(
      addVersion(ctx.deps, {
        row,
        author: self(ctx),
        parentVersion: input.parentVersion,
        content: input.content as StructuredContent,
        note: input.note ?? null,
        ...(input.title ? { title: input.title } : {}),
      }),
    );
    await ctx.recordAction({
      kind: "file_updated",
      target: { type: "file", id: row.id, title: saved.row.title },
      params: { fromVersion: row.version, toVersion: saved.row.version },
    });
    return `Saved version ${saved.row.version} of "${saved.row.title}".`;
  },
});

const shareFile = defineStored({
  name: "share_drive_file",
  description:
    "Bring a Drive file into this conversation as an attachment (only if the person asking can see it).",
  effect: "K1",
  input: z.object({ fileId: z.string().min(1) }),
  async run(ctx, input) {
    const row = await visibleFile(ctx, input.fileId);
    // The card shows the file's title to everyone in this conversation: only a workspace file, or one of this
    // same channel, has that audience.
    if (row.channelId && row.channelId !== ctx.channel.id)
      throw new ToolInputError(
        `"${row.title}" belongs to another channel; this conversation's people may not all see it`,
      );
    await ctx.postCard(row.title, {
      files: [{ id: row.id, version: row.version, title: row.title, deleted: false }],
    });
    return `Shared "${row.title}" here.`;
  },
});

const generateDriveArtifactTool = defineStored({
  name: "generate_drive_artifact",
  description:
    "Generate a binary PDF, DOCX, PPTX, or XLSX file from a structured declarative spec and save it in the Drive (attached to this conversation). Pass fileId and parentVersion to save a new version of an existing binary Drive file.",
  effect: "K1",
  input: z.object({
    title: z.string().trim().min(1).max(200),
    fileName: z.string().trim().min(1).max(255).optional(),
    spec: artifactSpecSchema,
    note: z.string().max(300).optional(),
    fileId: z.string().min(1).optional(),
    parentVersion: z.number().int().min(1).optional(),
    share: z.boolean().default(false),
  }),
  async run(ctx, input) {
    const grants = await grantsOf(ctx.deps.db, ctx.agent.id);
    const allow = allowance(grants);
    const hasOwnTool = grants.some(
      (g) => g.connectionId === "" && g.scope === "tool:generate_drive_artifact",
    );
    const requiredBuiltin = input.fileId ? "update_drive_file" : "create_drive_file";
    if (
      allow.denied("generate_drive_artifact") ||
      allow.denied(requiredBuiltin) ||
      (!allow.builtin(requiredBuiltin) && !hasOwnTool)
    ) {
      throw new ToolInputError(
        input.fileId
          ? "You do not have permission to update files in the Drive"
          : "You do not have permission to write files to the Drive",
      );
    }

    if (input.fileId) {
      if (input.parentVersion === undefined) {
        throw new ToolInputError("parentVersion is required when saving a new version of an existing file");
      }
      const existingRow = await visibleFile(ctx, input.fileId);
      if (input.share && existingRow.channelId && existingRow.channelId !== ctx.channel.id) {
        throw new ToolInputError(
          `"${existingRow.title}" belongs to another channel; this conversation's people may not all see it`,
        );
      }
      const saved = await domain(
        generateAndStoreArtifact(ctx.deps, {
          workspaceId: ctx.workspaceId,
          title: input.title,
          fileName: input.fileName,
          author: self(ctx),
          spec: input.spec,
          note: input.note ?? null,
          existing: { row: existingRow, parentVersion: input.parentVersion },
        }),
      );
      await ctx.recordAction({
        kind: "file_updated",
        target: { type: "file", id: saved.row.id, title: saved.row.title },
        params: { fromVersion: existingRow.version, toVersion: saved.row.version },
      });
      if (input.share) {
        await ctx.postCard(saved.row.title, {
          files: [{ id: saved.row.id, version: saved.row.version, title: saved.row.title, deleted: false }],
        });
      }
      return `Saved version ${saved.row.version} of "${saved.row.title}" (${saved.row.id}, ${saved.artifact.fileName}, ${saved.artifact.bytes.byteLength} bytes).`;
    }

    const saved = await domain(
      generateAndStoreArtifact(ctx.deps, {
        workspaceId: ctx.workspaceId,
        title: input.title,
        fileName: input.fileName,
        author: self(ctx),
        spec: input.spec,
        channelId: ctx.channel.id,
        threadId: ctx.threadId,
        note: input.note ?? null,
      }),
    );
    await ctx.recordAction({
      kind: "file_created",
      target: { type: "file", id: saved.row.id, title: saved.row.title },
    });
    if (input.share) {
      await ctx.postCard(saved.row.title, {
        files: [{ id: saved.row.id, version: saved.row.version, title: saved.row.title, deleted: false }],
      });
    }
    return `Created ${saved.artifact.format.toUpperCase()} "${saved.row.title}" (${saved.row.id}, ${saved.artifact.fileName}, ${saved.artifact.bytes.byteLength} bytes).`;
  },
});

// ---- Wiki ----

/**
 * Who reads the wiki in the run: the agent and the person who asked, with the intersection of what both read
 * (as in the search). Without a person (a routine, another agent), only the agent.
 */
export const wikiViewer = (ctx: ToolContext): WikiViewer => ({
  workspaceId: ctx.workspaceId,
  agentId: ctx.agent.id,
  ...(ctx.personId ? { userId: ctx.personId } : ctx.trigger ? { userId: ctx.trigger.authorId } : {}),
});

const readWikiPage = defineStored({
  name: "open_wiki_page",
  description:
    "Read a whole wiki page by its slug. Its version is the parent_version for update_wiki_page and propose_wiki_edit. " +
    "Open comments on the page come after the text.",
  effect: "K0",
  input: z.object({ slug: z.string().min(1).max(120) }),
  async run(ctx, input) {
    const mask = (s: string) => (ctx.redact ? ctx.redact(s) : s);
    const page = await domain(pageBySlug(ctx.deps.db, wikiViewer(ctx), input.slug));
    // A private draft's or pure script's read leaves no trace others see (the page's readers).
    if (!ctx.draftFor && !ctx.pureRead) await recordRead(ctx.deps, page.id, self(ctx));
    const { comments, proposals } = await annotationsOf(ctx.deps.db, page);
    const open = comments.filter((c) => !c.parentId && c.status === "open");
    const pending = proposals.filter((p) => p.status === "pending").length;
    // Redact BEFORE `short()` so secrets straddling any truncation boundary never leak fragments.
    const notes = [
      page.agentEdits === "propose" ? "This page takes changes only as proposals (propose_wiki_edit)." : "",
      pending ? `${pending} proposal(s) wait for review.` : "",
      ...open.map((c) => {
        const replies = comments.filter((r) => r.parentId === c.id).length;
        const quote = c.anchor
          ? ` on "${short(mask(c.anchor.quote), 120)}"${c.anchorState === "orphan" ? " (text gone)" : ""}`
          : "";
        return `- comment ${c.id}${quote}: ${short(mask(c.body), 300)}${replies ? ` (${replies} replies)` : ""}`;
      }),
    ].filter(Boolean);
    const head = `# ${mask(page.title)} (version ${page.version}${page.locked ? ", locked" : ""})`;
    return `${head}\n\n${short(mask(page.body), 15_000)}${notes.length ? `\n\n---\n${notes.join("\n")}` : ""}`;
  },
});

const actingFor = (ctx: ToolContext) => ({
  ...self(ctx),
  ...(ctx.trigger ? { actingFor: ctx.trigger.authorId } : {}),
});

const createWikiPage = defineStored({
  name: "add_wiki_page",
  description: "Create a wiki page when someone asks for it. Use [[Page title]] to link other pages.",
  effect: "K1",
  input: z.object({
    title: z.string().trim().min(1).max(200),
    body: z.string().max(200_000),
    folder: z.string().max(200).optional(),
    tags: z.array(z.string().max(40)).max(20).optional(),
  }),
  async run(ctx, input) {
    const row = await domain(
      createPage(ctx.deps, { workspaceId: ctx.workspaceId, ...input, author: actingFor(ctx) }),
    );
    await ctx.recordAction({
      kind: "wiki_written",
      target: { type: "wiki", id: row.id, slug: row.slug, title: row.title },
    });
    return `Created wiki page "${row.title}" (${row.slug}).`;
  },
});

const updateWikiInput = z
  .object({
    slug: z.string().min(1).max(120),
    parent_version: z.number().int().min(1),
    mode: z.enum(["edit", "append", "replace"]).default("edit"),
    edits: z
      .array(
        z.object({
          old_str: z.string().min(1).max(50_000),
          new_str: z.string().max(200_000),
          replace_all: z.boolean().optional(),
        }),
      )
      .min(1)
      .max(20)
      .optional(),
    text: z.string().min(1).max(200_000).optional(),
    note: z.string().max(300).optional(),
  })
  .refine((v) => (v.mode === "edit" ? !!v.edits : !!v.text), {
    message: 'mode "edit" needs edits; "append" and "replace" need text',
  });

/** The page's new body, the text added and the warnings: the plan (preview and hash) and the run use the same. */
async function wikiUpdate(ctx: ToolContext, input: z.infer<typeof updateWikiInput>) {
  const row = await domain(pageBySlug(ctx.deps.db, wikiViewer(ctx), input.slug));
  if (row.agentEdits === "propose")
    throw new ToolInputError(
      `"${row.title}" takes changes only as proposals: call propose_wiki_edit with the same edits (old_str/new_str).`,
    );
  const warnings: string[] = [];
  const stale = row.version !== input.parent_version;
  if (stale && input.mode === "replace")
    throw new ToolInputError(
      `"${row.title}" changed since version ${input.parent_version} (now ${row.version}). Read it again; replacing the whole body would erase that change.`,
    );
  if (stale)
    warnings.push(
      `The page changed since version ${input.parent_version} (now ${row.version}); your change was applied to the latest text. Read it again to check.`,
    );
  let body: string;
  let added: string;
  if (input.mode === "edit") {
    const edits = (input.edits ?? []).map((e) => ({
      oldStr: e.old_str,
      newStr: e.new_str,
      replaceAll: e.replace_all,
    }));
    const out = applyEdits(row.body, edits);
    if (!out.ok)
      throw new ToolInputError(
        `${editFailureMessage(out)}${stale ? ` The page changed since version ${input.parent_version} (now ${row.version}).` : ""}`,
      );
    body = out.text;
    added = edits.map((e) => e.newStr).join("\n");
  } else {
    const text = input.text ?? "";
    body = input.mode === "append" ? `${row.body.replace(/\s+$/, "")}\n\n${text}` : text;
    added = text;
    if (input.mode === "replace" && body.length < row.body.length / 2)
      warnings.push(
        `The new body is less than half the size of the old one (${body.length} vs ${row.body.length} characters).`,
      );
  }
  if (body.length > MAX_BODY) throw new ToolInputError(`The page would pass ${MAX_BODY} characters`);
  return { row, body, added, warnings };
}

// A safe edit: the agent says which version it read the page at (`parent_version`) and swaps quoted passages
// (`old_str`/`new_str`) instead of sending the whole body. If the page changed since the read, a swap by
// passage still lands in the right place (with a warning); replacing the whole body is rejected.
const updateWikiPage = defineStored({
  name: "update_wiki_page",
  description:
    "Change a wiki page when someone asks. Read it first and pass its version as parent_version. " +
    'Prefer mode "edit" with edits [{old_str, new_str}]: each old_str must match the current text exactly once ' +
    '(or set replace_all). "append" adds a section at the end; "replace" swaps the whole body and only works ' +
    "if nobody saved since parent_version. Locked pages can't be changed by agents.",
  effect: "K1",
  input: updateWikiInput,
  // The preview and the hash use the same new body the run saves (`wikiUpdate`).
  async plan(ctx, input) {
    const { row, body, added } = await wikiUpdate(ctx, input);
    return {
      payload: { pageId: row.id, version: row.version, body },
      preview: {
        title: `Update wiki "${row.title}"`,
        body,
        links: linksIn(added),
        diff: lineDiff(row.body, body),
      },
      card: { params: { title: row.title } },
      editable: input.mode === "edit" ? [] : ["text"],
    };
  },
  async run(ctx, input) {
    const { row, body, added, warnings } = await wikiUpdate(ctx, input);
    for (const t of await missingTargets(ctx.deps.db, ctx.workspaceId, added, wikiViewer(ctx)))
      warnings.push(`[[${t}]] does not match any page (it will show as a link to a new page).`);
    const saved = await domain(
      savePage(ctx.deps, {
        row,
        author: actingFor(ctx),
        canBypassLock: false,
        parentVersion: row.version,
        body,
        note: input.note ?? null,
      }),
    );
    await ctx.recordAction({
      kind: "wiki_updated",
      target: { type: "wiki", id: row.id, slug: row.slug, title: row.title },
      params: { fromVersion: row.version, toVersion: saved.version },
    });
    const head = `Saved version ${saved.version} of "${row.title}".`;
    return warnings.length ? `${head}\nWarnings:\n${warnings.map((w) => `- ${w}`).join("\n")}` : head;
  },
});

const proposeWikiEdit = defineStored({
  name: "propose_wiki_edit",
  description:
    "Propose changes to a wiki page without changing it: a person accepts or rejects each change. " +
    "Read the page first and pass its version as parent_version. Each edit's old_str must match the current text exactly once.",
  effect: "K1",
  input: z.object({
    slug: z.string().min(1).max(120),
    parent_version: z.number().int().min(1),
    edits: z
      .array(z.object({ old_str: z.string().min(1).max(50_000), new_str: z.string().max(200_000) }))
      .min(1)
      .max(MAX_HUNKS),
    note: z.string().max(500).default(""),
  }),
  async run(ctx, input) {
    const page = await domain(pageBySlug(ctx.deps.db, wikiViewer(ctx), input.slug));
    const edits = input.edits.map((e) => ({ oldStr: e.old_str, newStr: e.new_str }));
    const { row, warnings } = await domain(
      proposeWikiChanges(ctx.deps, {
        page,
        author: actingFor(ctx),
        parentVersion: input.parent_version,
        edits,
        note: input.note,
      }),
    );
    const head = `Proposed ${row.hunks.length} change(s) to "${page.title}" (proposal ${row.id}). A person reviews each one on the page.`;
    return warnings.length ? `${head}\nWarnings:\n${warnings.map((w) => `- ${w}`).join("\n")}` : head;
  },
});

const linkToWiki = defineStored({
  name: "link_to_wiki",
  description:
    "Link one wiki page to another (adds a [[link]] at the end of the first page) when someone asks.",
  effect: "K1",
  input: z.object({ from: z.string().min(1).max(120), to: z.string().min(1).max(120) }),
  async run(ctx, input) {
    const from = await domain(pageBySlug(ctx.deps.db, wikiViewer(ctx), input.from));
    const to = await domain(pageBySlug(ctx.deps.db, wikiViewer(ctx), input.to));
    if (from.agentEdits === "propose")
      throw new ToolInputError(`"${from.title}" takes changes only as proposals: use propose_wiki_edit.`);
    if (from.body.includes(`[[${to.title}]]`) || from.body.includes(`[[${to.slug}]]`))
      return "Already linked.";
    // The link writes the target's title where the first page's readers see it.
    if (!audienceWithin(from.access, to.access))
      throw new ToolInputError(
        `Not everyone who reads "${from.title}" can read the page you want to link; ask a person to link it`,
      );
    const body = `${from.body.replace(/\s+$/, "")}\n\nSee also: [[${to.title}]]`;
    if (body.length > MAX_BODY) throw new ToolInputError(`The page would pass ${MAX_BODY} characters`);
    const saved = await domain(
      savePage(ctx.deps, {
        row: from,
        author: actingFor(ctx),
        canBypassLock: false,
        body,
        note: `link to ${to.slug}`,
      }),
    );
    await ctx.recordAction({
      kind: "wiki_updated",
      target: { type: "wiki", id: from.id, slug: from.slug, title: from.title },
      params: { fromVersion: from.version, toVersion: saved.version },
    });
    return `Linked "${from.title}" to "${to.title}".`;
  },
});

// ---- Issues ----

// The agent reads and changes an issue only as far as both it and the person it acts for see it (`wikiViewer`):
// one of a channel either doesn't read answers like a missing number.

const listIssues = defineStored({
  name: "list_issues",
  description: "List the workspace's issues (tasks), optionally searching by text, or open one by number.",
  effect: "K0",
  input: z.object({ q: z.string().max(200).optional(), number: z.number().int().min(1).optional() }),
  async run(ctx, input) {
    const { db } = ctx.deps;
    if (ctx.pureRead) {
      if (input.number) {
        const i = await domain(issueNumberSeenBy(db, wikiViewer(ctx), input.number));
        const [col] = await db
          .select({ stage: boardColumns.stage })
          .from(boardColumns)
          .where(eq(boardColumns.id, i.columnId));
        const crit = i.criteria.map((c) => `- [${c.done ? "x" : " "}] ${c.text}`).join("\n");
        return `#${i.number} ${i.title} · ${col?.stage ?? "unknown"} · priority ${i.priority}\n\n${i.description}\n${crit}`.trim();
      }
      const like = input.q ? `%${escapeLike(input.q)}%` : null;
      // Single joined read: never lazily initializes `boardColumns` and never races a newly created board.
      const rows = await db
        .select({ issue: issues, stage: boardColumns.stage })
        .from(issues)
        .leftJoin(boardColumns, eq(issues.columnId, boardColumns.id))
        .where(
          and(
            eq(issues.workspaceId, ctx.workspaceId),
            visibleIssuesSql(wikiViewer(ctx)),
            like ? or(ilike(issues.title, like), ilike(issues.description, like)) : undefined,
          ),
        )
        .orderBy(desc(issues.updatedAt))
        .limit(40);
      if (rows.length === 0) return "No issues found.";
      return rows.map((r) => `#${r.issue.number} ${r.issue.title} · ${r.stage ?? "unknown"}`).join("\n");
    }
    const cols = new Map((await columnsOf(db, ctx.workspaceId)).map((c) => [c.id, c.stage]));
    if (input.number) {
      const i = await domain(issueNumberSeenBy(db, wikiViewer(ctx), input.number));
      const crit = i.criteria.map((c) => `- [${c.done ? "x" : " "}] ${c.text}`).join("\n");
      return `#${i.number} ${i.title} · ${cols.get(i.columnId)} · priority ${i.priority}\n\n${i.description}\n${crit}`.trim();
    }
    const like = input.q ? `%${escapeLike(input.q)}%` : null;
    const rows = await db
      .select()
      .from(issues)
      .where(
        and(
          eq(issues.workspaceId, ctx.workspaceId),
          visibleIssuesSql(wikiViewer(ctx)),
          like ? or(ilike(issues.title, like), ilike(issues.description, like)) : undefined,
        ),
      )
      .orderBy(desc(issues.updatedAt))
      .limit(40);
    if (rows.length === 0) return "No issues found.";
    return rows.map((i) => `#${i.number} ${i.title} · ${cols.get(i.columnId)}`).join("\n");
  },
});

const createIssueTool = defineStored({
  name: "create_issue",
  description:
    "Create an issue (task) with acceptance criteria. Delegate it to yourself to work on it now (the person asking stays the assignee).",
  effect: "K1",
  input: z.object({
    title: z.string().trim().min(1).max(300),
    description: z.string().max(20_000).optional(),
    criteria: z.array(z.string().trim().min(1).max(500)).max(20).optional(),
    priority: z.enum(["none", "low", "medium", "high", "urgent"]).optional(),
    assignToMe: z.boolean().optional(),
  }),
  async run(ctx, input) {
    // Delegated to itself for someone: as of now (not as of the run's start) the person is still a member, the
    // agent still talks to them and both are in the run's channel, or nothing is written on their behalf. A run
    // nobody asked for (a routine) has no requester: the agent is the assignee and its session has no requester.
    const person = ctx.personId ?? null;
    if (input.assignToMe && person) {
      const { db } = ctx.deps;
      const agent = await domain(agentInWorkspace(db, ctx.workspaceId, ctx.agent.id));
      const [member] = await db
        .select({ userId: schema.members.userId })
        .from(schema.members)
        .where(and(eq(schema.members.workspaceId, ctx.workspaceId), eq(schema.members.userId, person)));
      if (agent.archivedAt || !member) throw new ToolInputError("Nobody can delegate this issue to you now.");
      await domain(requireCanTalk(db, agent, person));
      await domain(
        requireInScope(db, { workspaceId: ctx.workspaceId, channelId: ctx.channel.id }, person, agent.id),
      );
    }
    const row = await domain(
      createIssue(ctx.deps, {
        workspaceId: ctx.workspaceId,
        title: input.title,
        description: input.description,
        criteria: input.criteria,
        priority: input.priority,
        // The agent is the delegate; whoever asked is the assignee.
        assignee: input.assignToMe ? (person ? { type: "person", id: person } : self(ctx)) : null,
        delegate: input.assignToMe ? self(ctx) : null,
        channelId: ctx.channel.id,
        source: { kind: "agent", id: ctx.agent.id },
        author: self(ctx),
      }),
    );
    // The receipt first: the issue exists, so the person can undo it whatever happens to the session.
    await ctx.recordAction({
      kind: "issue_opened",
      target: { type: "issue", id: row.id, number: row.number, title: row.title },
      params: { columnId: row.columnId },
    });
    if (input.assignToMe) {
      try {
        await startSession(ctx.deps, {
          issue: row,
          agent: ctx.agent,
          trigger: "agent",
          by: person ? { workspaceId: ctx.workspaceId, userId: person } : null,
          keepOpen: true,
          run: { runId: ctx.runId, channelId: ctx.channel.id },
        });
      } catch (err) {
        log.error("issue.session_open_failed", { issueId: row.id, runId: ctx.runId, err });
        return `Created issue #${row.number}, but its session didn't open: it is delegated to you without one.`;
      }
    }
    return `Created issue #${row.number}.`;
  },
});

const STAGES = ["todo", "in_progress", "reviewing", "canceled"] as const satisfies readonly IssueStage[];

const updateIssueTool = defineStored({
  name: "update_issue",
  description:
    "Update an issue: move it to todo, in_progress, reviewing or canceled (only a person marks it done), change priority or title, or link a pull request URL.",
  effect: "K1",
  input: z.object({
    number: z.number().int().min(1),
    status: z.enum(STAGES).optional(),
    priority: z.enum(["none", "low", "medium", "high", "urgent"]).optional(),
    title: z.string().trim().min(1).max(300).optional(),
    // http(s) only: the link becomes an href on the issue, and z.url() alone accepts javascript: and data:.
    pullRequest: z
      .url({ protocol: /^https?$/ })
      .max(500)
      .optional(),
  }),
  async run(ctx, input) {
    const { db } = ctx.deps;
    const row = await domain(issueNumberSeenBy(db, wikiViewer(ctx), input.number));
    const cols = await columnsOf(db, ctx.workspaceId);
    const current = cols.find((c) => c.id === row.columnId);
    const column =
      input.status && current?.stage !== input.status
        ? cols.find((c) => c.stage === input.status)
        : undefined;
    const change = {
      ...(column ? { columnId: column.id } : {}),
      ...(input.priority ? { priority: input.priority } : {}),
      ...(input.title ? { title: input.title } : {}),
      ...(input.pullRequest && !row.pullRequests.includes(input.pullRequest)
        ? { pullRequests: [...row.pullRequests, input.pullRequest] }
        : {}),
    };
    if (Object.keys(change).length === 0) return "Nothing to change.";
    const previous = {
      columnId: row.columnId,
      priority: row.priority,
      title: row.title,
      pullRequests: row.pullRequests,
    };
    await domain(updateIssue(ctx.deps, row, change, self(ctx)));
    await ctx.recordAction({
      kind: "issue_edited",
      target: { type: "issue", id: row.id, number: row.number, title: row.title },
      params: { previous, change },
    });
    return `Updated issue #${row.number}.`;
  },
});

const commentIssue = defineStored({
  name: "comment_issue",
  description: "Comment on an issue (progress, blockers, what you found).",
  effect: "K1",
  input: z.object({ number: z.number().int().min(1), text: z.string().trim().min(1).max(20_000) }),
  async run(ctx, input) {
    const { db } = ctx.deps;
    const row = await domain(issueNumberSeenBy(db, wikiViewer(ctx), input.number));
    // The comment and its receipt commit together; the notification goes after, and its failure doesn't undo them.
    const act = await db.transaction(async (tx) => {
      const [saved] = await tx
        .insert(issueTimeline)
        .values({
          id: newId("iact"),
          issueId: row.id,
          kind: "comment",
          text: input.text,
          author: self(ctx),
          createdAt: ctx.deps.now(),
        })
        .returning();
      if (!saved) throw new Error("comment insert failed");
      await ctx.recordAction(
        {
          kind: "issue_commented",
          target: { type: "issue", id: row.id, number: row.number, title: row.title },
          params: { activityId: saved.id },
        },
        tx,
      );
      return saved;
    });
    await notifyComment(ctx.deps, row, self(ctx), input.text).catch((err: unknown) =>
      log.warn("tool.comment_notify_failed", { issueId: row.id, activityId: act.id, err }),
    );
    return `Commented on #${row.number}.`;
  },
});

// ---- Calendar ----

/** Whoever asked, as a member (to see their calendar). */
async function asRequester(ctx: ToolContext): Promise<WorkspaceMember> {
  if (!ctx.trigger) throw new ToolInputError("Nobody asked: there's no calendar to look at");
  const [m] = await ctx.deps.db
    .select()
    .from(members)
    .where(and(eq(members.workspaceId, ctx.workspaceId), eq(members.userId, ctx.trigger.authorId)));
  if (!m) throw new ToolInputError("Requester is not a member");
  return { workspaceId: ctx.workspaceId, userId: m.userId, role: m.role, handle: m.handle };
}

/** "2026-11-03 09:00": the time as the person reads it in their zone. */
function localLabel(at: Date, tz: string): string {
  const p = localParts(at, tz);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${p.y}-${two(p.m)}-${two(p.d)} ${two(p.hh)}:${two(p.mm)}`;
}

const listEvents = defineStored({
  name: "list_events",
  description:
    "List calendar events of the person asking between two dates (default: the next 7 days), with ids and local times. Outside the person's DM, events only some people see (their own, or imported from Google) show as busy time without details.",
  effect: "K0",
  input: z.object({
    from: z.iso.datetime({ offset: true }).optional(),
    to: z.iso.datetime({ offset: true }).optional(),
  }),
  async run(ctx, input) {
    const me = await asRequester(ctx);
    const tz = await timezoneOf(ctx.deps.db, ctx.workspaceId, me.userId);
    const from = input.from ? new Date(input.from) : ctx.deps.now();
    const to = input.to ? new Date(input.to) : new Date(from.getTime() + 7 * 86_400_000);
    if (to < from) throw new ToolInputError("The range ends before it starts: `to` must be after `from`");
    const events = (await eventsInRange(ctx.deps.db, me, from, to)).flatMap((r) => expand(r, from, to));
    if (events.length === 0) return `No events. (Times are in ${tz}.)`;
    // The result stays in this conversation: outside the person's own DM, an event that only some people see
    // (theirs, or a copy from their Google Calendar) is just busy time.
    const ownDm = ctx.channel.kind === "dm" && ctx.trigger?.authorId === me.userId;
    const shared = (e: CalendarEvent) => ownDm || !e.participants.some((p) => p.type === "person");
    return [
      `Times in ${tz}.`,
      ...events
        .sort((a, b) => a.start.localeCompare(b.start))
        .slice(0, 50)
        .map((e) => {
          const when = `${localLabel(new Date(e.start), tz)} → ${localLabel(new Date(e.end), tz)} (${e.start})`;
          if (!shared(e)) return `[private] ${when} · busy`;
          return `[${e.id}${e.recurrence ? " · repeats" : ""}] ${when} · ${e.title}${e.location ? ` · ${e.location}` : ""}`;
        }),
    ].join("\n");
  },
});

async function personIds(ctx: ToolContext, handles: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const h of handles) {
    const handle = h.replace(/^@/, "").toLowerCase();
    const [m] = await ctx.deps.db
      .select({ id: members.userId })
      .from(members)
      .where(and(eq(members.workspaceId, ctx.workspaceId), eq(members.handle, handle)));
    if (!m) throw new ToolInputError(`Nobody with handle @${handle}`);
    out.push(m.id);
  }
  return out;
}

const WORK_START = 9 * 60;
const WORK_END = 18 * 60;

/** Weekdays 9:00 to 18:00 in the asking person's zone; busy comes from the calendar and the outside calendars. */
const findFreeTime = defineStored({
  name: "find_available_time",
  description:
    "Find times when the person asking and the given people (by @handle) are all free, on weekdays between 9:00 and 18:00 in the asking person's time zone, in the next days. Counts busy time from their outside calendars too.",
  effect: "K0",
  input: z.object({
    handles: z.array(z.string()).max(10).default([]),
    durationMinutes: z.number().int().min(15).max(480).default(30),
    days: z.number().int().min(1).max(14).default(5),
  }),
  async run(ctx, input) {
    const me = await asRequester(ctx);
    const tz = await timezoneOf(ctx.deps.db, ctx.workspaceId, me.userId);
    const people = [...new Set([me.userId, ...(await personIds(ctx, input.handles))])];
    const from = ctx.deps.now();
    const to = new Date(from.getTime() + input.days * 86_400_000);
    // An outside calendar not read to its end would show its busy time as free: no time is suggested over it.
    const unread = await unreadOutside(ctx.deps, ctx.workspaceId, people, to);
    if (unread.length > 0) {
      // Who has such a calendar is named only in the asker's own DM: elsewhere the conversation would learn it.
      const ownDm = ctx.channel.kind === "dm" && ctx.trigger?.authorId === me.userId;
      const who = await ctx.deps.db
        .select({ userId: members.userId, handle: members.handle })
        .from(members)
        .where(and(eq(members.workspaceId, ctx.workspaceId), inArray(members.userId, unread)));
      const whose = ownDm
        ? `(${who.map((m) => (m.userId === me.userId ? "yours" : `@${m.handle}`)).join(", ")})`
        : `of ${[unread.includes(me.userId) && "yours", unread.some((id) => id !== me.userId) && "someone you named"].filter(Boolean).join(" or ")}`;
      return `Can't tell when everyone is free: an outside calendar ${whose} hasn't been read in full, so its busy times aren't known. Ask its owner to check it on the calendar's Connect screen, or try without them.`;
    }
    const busy: [number, number][] = [];
    for (const userId of people) {
      const view = { ...me, userId };
      const rows = await eventsInRange(ctx.deps.db, view, from, to);
      // An import marked Free in Google shows on the calendar but leaves its time free, as in Google (E32).
      const free = await freeImports(ctx.deps.db, rows);
      for (const r of rows) {
        if (free.has(r.id)) continue;
        for (const e of expand(r, from, to)) busy.push([Date.parse(e.start), Date.parse(e.end)]);
      }
    }
    // One more than the read keeps: past it, the times left out would look free. Google's busy times count even
    // where no event here shows them (a copy from another workspace, an import a teammate deleted here).
    const outside = [
      ...(await busyOf(ctx.deps.db, ctx.workspaceId, people, from, to, BUSY_LIMIT + 1)),
      ...(await googleBusyOf(ctx.deps.db, ctx.workspaceId, people, from, to, BUSY_LIMIT + 1)),
    ];
    if (outside.length > BUSY_LIMIT)
      return "Too many busy times in these calendars to check them all: try fewer days or fewer people.";
    for (const b of outside) busy.push([b.start.getTime(), b.end.getTime()]);
    const slots: string[] = [];
    // Every zone's offset is a multiple of 15 minutes: a 15-minute grid in UTC holds each local :00 and :30.
    const step = 15 * 60_000;
    const len = input.durationMinutes * 60_000;
    let t = Math.ceil(from.getTime() / step) * step;
    while (t + len <= to.getTime() && slots.length < 8) {
      const start = new Date(t);
      const end = new Date(t + len);
      const p = localParts(start, tz);
      const q = localParts(end, tz);
      const day = new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay();
      const minutes = p.hh * 60 + p.mm;
      const endMinutes = q.hh * 60 + q.mm;
      const inHours =
        day >= 1 &&
        day <= 5 &&
        p.mm % 30 === 0 &&
        minutes >= WORK_START &&
        q.d === p.d &&
        endMinutes <= WORK_END &&
        endMinutes > minutes;
      if (inHours && !busy.some(([s, e]) => s < t + len && e > t)) {
        slots.push(`${localLabel(start, tz)} → ${localLabel(end, tz)} ${tz} (${start.toISOString()})`);
        t += 2 * 60 * 60_000; // spreads the suggestions
      } else t += step;
    }
    return slots.length ? slots.join("\n") : "No common free time found.";
  },
});

const slotSchema = z.object({
  start: z.iso.datetime({ offset: true }),
  end: z.iso.datetime({ offset: true }),
});

/**
 * Up to three times: the card goes to this conversation, a participant picks one there (or on the calendar) and
 * that one becomes the event. The other participants get a notice.
 */
const proposeEvent = defineStored({
  name: "propose_calendar_event",
  description:
    "Suggest a calendar event with up to 3 times: start/end plus up to 2 alternatives. A card goes to this conversation and a participant picks one time there; that time becomes the event. The other people are notified.",
  effect: "K1",
  input: z.object({
    title: z.string().trim().min(1).max(200),
    start: z.iso.datetime({ offset: true }),
    end: z.iso.datetime({ offset: true }),
    alternatives: z.array(slotSchema).max(2).default([]),
    handles: z.array(z.string()).max(20).default([]),
    note: z.string().max(1000).optional(),
  }),
  async run(ctx, input) {
    const me = await asRequester(ctx);
    const now = ctx.deps.now();
    const slots = [{ start: input.start, end: input.end }, ...input.alternatives].map((s) => ({
      start: new Date(s.start),
      end: new Date(s.end),
    }));
    for (const s of slots) {
      if (s.end <= s.start) throw new ToolInputError("Each time must end after it starts");
      if (s.start < now) throw new ToolInputError("That time is in the past: propose a future time");
    }
    if (new Set(slots.map((s) => `${s.start.getTime()}/${s.end.getTime()}`)).size !== slots.length)
      throw new ToolInputError("The same time appears twice: offer different times");
    const people = [...new Set([me.userId, ...(await personIds(ctx, input.handles))])];
    const participants = people.map((id) => ({ type: "person" as const, id }));
    const [row] = await ctx.deps.db
      .insert(calendarProposals)
      .values({
        id: newId("prop"),
        workspaceId: ctx.workspaceId,
        agentId: ctx.agent.id,
        title: input.title,
        start: new Date(Math.min(...slots.map((s) => s.start.getTime()))),
        end: new Date(Math.max(...slots.map((s) => s.end.getTime()))),
        options: slots.map((s) => ({ start: s.start.toISOString(), end: s.end.toISOString() })),
        participants,
        note: input.note ?? null,
        channelId: ctx.channel.id,
        createdAt: now,
      })
      .returning();
    if (!row) throw new Error("proposal insert failed");
    // Without its card a proposal stays off the calendar (it has a conversation and no message yet): a card that
    // never got saved takes the proposal with it, and a card posted again for the same proposal is the same message.
    // One saved before a later step failed is in the conversation: the proposal stays, linked to it.
    const clientId = `calendar-proposal:${row.id}`;
    let cardId: string;
    try {
      cardId = (await ctx.postCard(input.title, { calendarProposal: { proposalId: row.id } }, { clientId }))
        .id;
    } catch (err) {
      const [saved] = await ctx.deps.db
        .select({ id: schema.messages.id })
        .from(schema.messages)
        .where(and(eq(schema.messages.channelId, ctx.channel.id), eq(schema.messages.clientId, clientId)));
      if (!saved) {
        await ctx.deps.db.delete(calendarProposals).where(eq(calendarProposals.id, row.id));
        throw err;
      }
      log.warn("calendar.proposal_card_after_save_failed", { proposalId: row.id, err });
      cardId = saved.id;
    }
    // The card already makes the proposal visible (by its client id): the link is a shortcut, and failing to save it
    // doesn't fail the proposal, which a retry would duplicate.
    await ctx.deps.db
      .update(calendarProposals)
      .set({ messageId: cardId })
      .where(eq(calendarProposals.id, row.id))
      .catch((err) => log.warn("calendar.proposal_link_failed", { proposalId: row.id, err }));
    // The proposal exists from here: a notice that fails doesn't stop the others, nor a second proposal.
    let missed = 0;
    for (const userId of people.filter((id) => id !== me.userId)) {
      try {
        // An invitee who can't read this conversation picks on the calendar, where the proposal also shows.
        const reads = await canReadChannel(ctx.deps.db, {
          workspaceId: ctx.workspaceId,
          userId,
          channelId: ctx.channel.id,
        });
        await notify(ctx.deps, {
          workspaceId: ctx.workspaceId,
          userId,
          kind: "calendar_proposal",
          groupKey: `calendar_proposal:${row.id}`,
          actor: self(ctx),
          source: reads
            ? { channelId: ctx.channel.id, messageId: cardId, label: input.title }
            : { calendarProposalId: row.id, label: input.title },
          latest: { title: input.title, start: slots[0]?.start.toISOString() ?? "" },
        });
      } catch (err) {
        missed++;
        log.warn("calendar.proposal_notice_failed", { proposalId: row.id, userId, err });
      }
    }
    publishProposals(ctx.deps, ctx.workspaceId, participants);
    const proposed = `Proposed "${input.title}" with ${slots.length} time(s) (${row.id}). A participant picks one in this conversation; nothing is booked until then.`;
    return missed === 0
      ? proposed
      : `${proposed} ${missed} participant(s) didn't get the notice: don't propose again, tell them in the conversation.`;
  },
});

/**
 * Moves or renames an event the person asking may edit. It becomes an undoable action and a line in the event's
 * history; the other people get a notice. A whole series and past times stay with the person.
 */
const updateEvent = defineStored({
  name: "update_calendar_event",
  description:
    "Move or rename a calendar event the person asking can edit (use the id from list_events). Not for repeating events or past times. The person can undo it.",
  effect: "K1",
  input: z.object({
    eventId: z.string().min(1).max(64),
    title: z.string().trim().min(1).max(200).optional(),
    start: z.iso.datetime({ offset: true }).optional(),
    end: z.iso.datetime({ offset: true }).optional(),
    location: z.string().trim().max(300).nullable().optional(),
  }),
  async run(ctx, input) {
    const me = await asRequester(ctx);
    const { db } = ctx.deps;
    const seen = await domain(eventFor(db, me, input.eventId));
    const updated = await db.transaction(async (tx) => {
      // The event is read again under its lock: the change and its history start from what it is now.
      const [row] = await tx
        .select()
        .from(calendarEntries)
        .where(eq(calendarEntries.id, seen.id))
        .for("update");
      // Seen again too: an event made private meanwhile isn't changed by whom it no longer shows to.
      if (!row || !canSeeEvent(row, me)) throw new ToolInputError("Event not found");
      await domain(Promise.resolve().then(() => requireEditor(row, me)));
      // As in list_events: the receipt and the reply stay in this conversation, so outside the person's own DM an
      // event that only some people see isn't changed (E29).
      const ownDm = ctx.channel.kind === "dm" && ctx.trigger?.authorId === me.userId;
      if (!ownDm && row.participants.some((p) => p.type === "person"))
        throw new ToolInputError("This event is private to some people: ask in your own direct conversation");
      if (ruleOf(row)) throw new ToolInputError("This event repeats: ask the person to change the series");
      const start = input.start ? new Date(input.start) : row.start;
      const end = input.end ? new Date(input.end) : input.start ? eventEnd(row, start) : row.end;
      if (end <= start) throw new ToolInputError("The event must end after it starts");
      // As a person's change: a whole-day event still ends on a later day in its time zone.
      await domain(Promise.resolve().then(() => checkAllDay(row.allDay, start, end, row.timezone)));
      if ((input.start || input.end) && start < ctx.deps.now())
        throw new ToolInputError("That time is in the past: pick a future time");
      const [saved] = await tx
        .update(calendarEntries)
        .set({
          title: input.title ?? row.title,
          start,
          end,
          location: input.location !== undefined ? input.location : row.location,
          updatedAt: ctx.deps.now(),
        })
        .where(eq(calendarEntries.id, row.id))
        .returning();
      if (!saved) throw new ToolInputError("Event not found");
      const actionId = newId("act");
      await ctx.recordAction(
        {
          id: actionId,
          kind: "calendar_event_updated",
          target: { type: "event", id: row.id, title: saved.title },
          params: { eventId: row.id },
        },
        tx,
      );
      await recordChange(
        { ...ctx.deps, db: tx },
        {
          workspaceId: ctx.workspaceId,
          entryId: row.id,
          actor: self(ctx),
          kind: "updated",
          before: row,
          after: saved,
          actionId,
        },
        { emit: true },
      );
      return saved;
    });
    publishEvent(ctx.deps, updated);
    const people = new Set(updated.participants.filter((p) => p.type === "person").map((p) => p.id));
    if (updated.createdBy.type === "person") people.add(updated.createdBy.id);
    people.delete(me.userId);
    for (const userId of people)
      await notify(ctx.deps, {
        workspaceId: ctx.workspaceId,
        userId,
        kind: "calendar_change",
        groupKey: `calendar_change:${updated.id}`,
        actor: self(ctx),
        source: { calendarEventId: updated.id, label: updated.title },
        latest: { title: updated.title, start: updated.start.toISOString() },
      }).catch((err: unknown) =>
        log.warn("calendar.change_notify_failed", { eventId: updated.id, userId, err }),
      );
    const tz = await timezoneOf(db, ctx.workspaceId, me.userId);
    return `Updated "${updated.title}": ${localLabel(updated.start, tz)} → ${localLabel(updated.end, tz)} ${tz}. The person can undo it.`;
  },
});

// ---- Routines ----

const createRoutineTool = defineStored({
  name: "schedule_routine",
  description:
    'Create a recurring routine for yourself in this conversation, from a schedule phrase like "every weekday at 9am" or "every monday at 10am". Runs on behalf of the person asking.',
  effect: "K1",
  input: z.object({
    name: z.string().trim().max(120).optional(),
    prompt: z.string().trim().min(1).max(10_000),
    schedule: z.string().trim().min(1).max(200),
    timezone: z.string().max(64).default("UTC"),
  }),
  async run(ctx, input) {
    const me = await asRequester(ctx);
    const parsed = parseSchedulePhrase(input.schedule, input.timezone, ctx.deps.now());
    if (!parsed.ok) throw new ToolInputError(`Couldn't understand the schedule (${parsed.code})`);
    const trigger: RoutineTrigger =
      parsed.kind === "once"
        ? { kind: "once", at: parsed.at.toISOString(), timezone: input.timezone }
        : { kind: "schedule", rule: parsed.rule };
    const target =
      ctx.channel.kind === "dm"
        ? { kind: "dm" as const }
        : { kind: "channel" as const, channelId: ctx.channel.id };
    let row: RoutineRow;
    try {
      row = await insertRoutine(ctx.deps, {
        workspaceId: ctx.workspaceId,
        content: {
          name: input.name || short(input.prompt.split("\n")[0] ?? "Routine", 60),
          prompt: input.prompt,
          agentId: ctx.agent.id,
          target,
          triggers: [trigger],
          policy: DEFAULT_POLICY,
        },
        active: true,
        createdBy: me.userId,
        author: { type: "agent", id: ctx.agent.id },
      });
    } catch (err) {
      if (err instanceof HttpError && err.code.startsWith("rule."))
        throw new ToolInputError("That schedule has no future run");
      throw err;
    }
    await ctx.recordAction({
      kind: "routine_scheduled",
      target: { type: "routine", id: row.id, title: row.name },
    });
    return `Created routine "${row.name}"; next run ${row.nextFireAt?.toISOString() ?? "—"}.`;
  },
});

/**
 * Whether everyone in this run's conversation may know about the routine: one of this channel, of a public
 * channel, or of a file or a debate (the whole workspace sees those). A routine that writes to a person's DM or
 * conversation, or starts a sector's process (its runs are the sector's), shows only in a DM run that person
 * started.
 */
async function inRunAudience(ctx: ToolContext, row: RoutineRow): Promise<boolean> {
  const target = targetOf(row);
  switch (target.kind) {
    case "file":
    case "debate":
      return true;
    case "channel": {
      if (target.channelId === ctx.channel.id) return true;
      const channel = await channelInWorkspace(ctx.deps.db, ctx.workspaceId, target.channelId);
      return channel?.kind === "channel" && channel.visibility === "public";
    }
    case "dm":
    case "conversation":
    case "process":
      return ctx.channel.kind === "dm" && row.createdBy === ctx.trigger?.authorId;
  }
}

/**
 * The agent's routines this run may show or change: the ones its conversation's audience may know about and,
 * when a person asked, only those they see too (`canSeeRoutine`); from a run, the conversation's audience still
 * holds.
 */
async function seenRoutines(ctx: ToolContext, rows: RoutineRow[]): Promise<RoutineRow[]> {
  const me = ctx.trigger ? await asRequester(ctx) : null;
  const out: RoutineRow[] = [];
  for (const r of rows) {
    if (!(await inRunAudience(ctx, r))) continue;
    if (me && !(await canSeeRoutine(ctx.deps, me, r))) continue;
    out.push(r);
  }
  return out;
}

const listRoutinesTool = defineStored({
  name: "list_routines",
  description: "List your routines.",
  effect: "K0",
  input: z.object({}),
  async run(ctx) {
    const all = await ctx.deps.db
      .select()
      .from(routines)
      .where(and(eq(routines.workspaceId, ctx.workspaceId), eq(routines.agentId, ctx.agent.id)))
      .orderBy(asc(routines.createdAt));
    const rows = await seenRoutines(ctx, all);
    if (rows.length === 0) return "You have no routines.";
    return rows
      .map((r) => {
        const target = targetOf(r);
        const what = target.kind === "process" ? ` · starts process ${target.processId}` : "";
        return `${r.id} · "${r.name}"${what} · ${r.active ? "active" : "paused"} · next ${r.nextFireAt?.toISOString() ?? "—"}`;
      })
      .join("\n");
  },
});

const updateRoutineTool = defineStored({
  name: "update_routine",
  description: "Change one of your routines: instructions, schedule phrase, or pause/resume.",
  effect: "K1",
  input: z.object({
    routineId: z.string().min(1),
    prompt: z.string().trim().min(1).max(10_000).optional(),
    schedule: z.string().trim().min(1).max(200).optional(),
    timezone: z.string().max(64).default("UTC"),
    active: z.boolean().optional(),
  }),
  async run(ctx, input) {
    const { db } = ctx.deps;
    const [found] = await db
      .select()
      .from(routines)
      .where(
        and(
          eq(routines.id, input.routineId),
          eq(routines.workspaceId, ctx.workspaceId),
          eq(routines.agentId, ctx.agent.id),
        ),
      );
    if (!found || !(await seenRoutines(ctx, [found])).length)
      throw new ToolInputError(`Routine ${input.routineId} not found`);
    if (input.schedule === undefined && input.active === undefined && !input.prompt)
      return "Nothing to change.";
    const parsed = input.schedule
      ? parseSchedulePhrase(input.schedule, input.timezone, ctx.deps.now())
      : null;
    if (parsed && !parsed.ok) throw new ToolInputError(`Couldn't understand the schedule (${parsed.code})`);
    // The state, the schedule and the next run come from the row as it is under the lock, not from the read. A
    // change of the content publishes a new version, by this agent.
    const row = await db.transaction(async (tx) => {
      const [locked] = await tx.select().from(routines).where(eq(routines.id, found.id)).for("update");
      if (!locked || JSON.stringify(locked.target) !== JSON.stringify(found.target))
        throw new ToolInputError(`Routine ${input.routineId} changed; list your routines again`);
      let triggers = triggersOf(locked);
      if (parsed?.ok) {
        const trigger: RoutineTrigger =
          parsed.kind === "once"
            ? { kind: "once", at: parsed.at.toISOString(), timezone: input.timezone }
            : { kind: "schedule", rule: parsed.rule };
        // The new time replaces the routine's timed trigger; the other triggers stay.
        const at = triggers.findIndex(isTimed);
        triggers = at >= 0 ? triggers.map((t, i) => (i === at ? trigger : t)) : [trigger, ...triggers];
      }
      try {
        await saveRoutine(
          { ...ctx.deps, db: tx },
          locked,
          {
            content: {
              ...routineContent(locked),
              ...(input.prompt ? { prompt: input.prompt } : {}),
              triggers,
            },
            active: input.active ?? locked.active,
            restart: !!input.schedule,
          },
          { type: "agent", id: ctx.agent.id },
        );
      } catch (err) {
        if (err instanceof HttpError && err.code.startsWith("rule."))
          throw new ToolInputError("That routine has no future run: give it a new schedule to turn it on");
        throw err;
      }
      return locked;
    });
    return `Updated routine "${row.name}".`;
  },
});

// ---- Debates ----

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
  return out;
}

const openDebateTool = defineStored({
  name: "open_debate",
  description:
    "Propose a debate between agents (by @handle) about a goal. Each agent answers blind first; extra challenge rounds (`rounds`, 0 = just vote) run only while they disagree. By default it posts a suggestion the person accepts; use open: true only when the person explicitly asked to start it now.",
  effect: "K1",
  input: z.object({
    title: z.string().trim().min(1).max(200),
    goal: z.string().trim().min(1).max(4000),
    agents: z.array(z.string()).min(1).max(8),
    rounds: z.number().int().min(0).max(10).optional(),
    open: z.boolean().default(false),
  }),
  async run(ctx, input) {
    const agentIds = [...new Set([...(await agentIdsByHandle(ctx, input.agents))])];
    if (!input.open) {
      await ctx.postCard(input.title, {
        debateSuggestion: {
          title: input.title,
          goal: input.goal,
          agentIds,
          state: "pending",
          debateId: null,
        },
      });
      return "Posted the suggestion; the person can open it.";
    }
    const debate = await domain(
      openDebate(ctx.deps, {
        workspaceId: ctx.workspaceId,
        title: input.title,
        goal: input.goal,
        agentIds,
        roundLimit: input.rounds,
        createdBy: self(ctx),
        requesterUserId: ctx.trigger?.authorId ?? null,
        channelId: ctx.channel.id,
        // A run that read outside content opens an untrusted debate: its conclusion carries that source (flag A).
        origin: {
          kind: "manual",
          agentId: ctx.agent.id,
          ...(untrustedSources(ctx.risk).length ? { untrusted: untrustedSources(ctx.risk).join(", ") } : {}),
        },
      }),
    );
    await ctx.postCard(debate.title, { debate: { debateId: debate.id, title: debate.title } });
    return `Opened debate ${debate.id}.`;
  },
});

/** A debate the agent and whoever asked see; otherwise "it doesn't exist", as on the screen. */
async function debateFor(ctx: ToolContext, debateId: string) {
  const { db } = ctx.deps;
  const debate = await domain(debateById(db, ctx.workspaceId, debateId));
  const who = requester(ctx);
  if (
    !(await agentCanSeeDebate(db, debate, ctx.agent.id)) ||
    (who && !(await canSeeDebate(db, debate, who.id)))
  )
    throw new ToolInputError("Debate not found");
  return debate;
}

const readDebate = defineStored({
  name: "read_debate",
  description: "Read a debate: its goal, status and what each participant said.",
  effect: "K0",
  input: z.object({ debateId: z.string().min(1) }),
  async run(ctx, input) {
    const { db } = ctx.deps;
    const debate = await debateFor(ctx, input.debateId);
    // The turns of the round in progress stay hidden; while the debate is open, an agent's turn shows only its
    // pseudonym (not even the agent itself knows who is who: the blind round holds here too).
    const posts = await db
      .select()
      .from(debatePosts)
      .where(and(eq(debatePosts.debateId, debate.id), eq(debatePosts.hiddenUntilRoundEnd, false)))
      .orderBy(asc(debatePosts.createdAt), asc(debatePosts.id));
    const lines = posts
      .map((p) => toPost(p, debate))
      .map((p) => {
        const who = p.author ? `${p.author.type}:${p.author.id}` : `participant ${p.pseudonym ?? "?"}`;
        const answer = p.claimData ? ` [answer: ${p.claimData.answer}]` : "";
        return `[round ${p.round}] ${who}${answer}: ${short(p.body, 1500)}`;
      });
    return `# ${debate.title} (${debate.status}, round ${debate.round}/${debate.roundLimit})\nGoal: ${debate.goal}\n\n${lines.join("\n\n") || "(no posts yet)"}`;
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
    // A post outside the turn belongs to who is at the table; the other agents don't join the debate this way.
    if (!debate.agentIds.includes(ctx.agent.id))
      throw new ToolInputError("You are not at this debate's table; ask whoever opened it to add you");
    // While the debate is open, the posts are anonymous and by round: a signed post outside the turn would
    // break the blind round and tell who is who.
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

export const CONTENT_TOOLS: readonly ToolDef<unknown>[] = [
  listFiles,
  readFile,
  createFileTool,
  updateFileTool,
  shareFile,
  generateDriveArtifactTool,
  readWikiPage,
  createWikiPage,
  updateWikiPage,
  proposeWikiEdit,
  linkToWiki,
  listIssues,
  createIssueTool,
  updateIssueTool,
  commentIssue,
  listEvents,
  findFreeTime,
  proposeEvent,
  updateEvent,
  createRoutineTool,
  listRoutinesTool,
  updateRoutineTool,
  openDebateTool,
  readDebate,
  postInDebate,
];

/** Everything the agent can call. */
export const AGENT_TOOLS: readonly ToolDef<unknown>[] = [
  ...BUILTIN_TOOLS,
  ...CODE_MODE_TOOLS,
  ...MEMORY_TOOLS,
  ...CONTENT_TOOLS,
  ...BASE_TOOLS,
];
