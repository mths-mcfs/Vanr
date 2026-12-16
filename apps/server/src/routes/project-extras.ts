// Named checklists on tasks and structured work tags over HTTP.
import {
  type IssueChecklistInput,
  type IssueChecklistItemInput,
  type IssueChecklistItemPatch,
  type IssueChecklistPatch,
  PROJECT_TONES,
  type WorkTagInput,
} from "@vanr/contract";
import type { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../context";
import { param, readJson, readQuery } from "../http";
import {
  createIssueChecklist,
  createIssueChecklistItem,
  createWorkTag,
  deleteIssueChecklist,
  deleteIssueChecklistItem,
  deleteWorkTag,
  listIssueChecklists,
  listWorkTags,
  updateIssueChecklist,
  updateIssueChecklistItem,
} from "../project-extras";
import { requireMember, WORKSPACE } from "../workspace-scope";

const CHECKLISTS = `${WORKSPACE}/issues/:issueId/checklists`;
const CHECKLIST = `${CHECKLISTS}/:checklistId`;
const WORK_TAGS = `${WORKSPACE}/work-tags`;

const id64 = z.string().min(1).max(64);
const tone = z.enum(PROJECT_TONES);
const position = z.number().finite().min(-1e12).max(1e12);
const isoDate = z.iso.date().nullable();

const createChecklistBody = z
  .object({
    title: z.string().trim().min(1).max(200),
    position: position.optional(),
  })
  .strict() satisfies z.ZodType<IssueChecklistInput>;

const updateChecklistBody = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    position: position.optional(),
  })
  .strict() satisfies z.ZodType<IssueChecklistPatch>;

const createItemBody = z
  .object({
    title: z.string().trim().min(1).max(300),
    done: z.boolean().optional(),
    assigneeId: id64.nullable().optional(),
    dueDate: isoDate.optional(),
    position: position.optional(),
  })
  .strict() satisfies z.ZodType<IssueChecklistItemInput>;

const updateItemBody = z
  .object({
    title: z.string().trim().min(1).max(300).optional(),
    done: z.boolean().optional(),
    assigneeId: id64.nullable().optional(),
    dueDate: isoDate.optional(),
    position: position.optional(),
  })
  .strict() satisfies z.ZodType<IssueChecklistItemPatch>;

const listTagsQuery = z.object({
  projectId: id64.optional(),
});

const createTagBody = z
  .object({
    name: z.string().trim().min(1).max(40),
    color: tone.optional(),
    projectId: id64.nullable().optional(),
  })
  .strict() satisfies z.ZodType<WorkTagInput>;

export function registerProjectExtras(app: Hono<AppEnv>) {
  // ---- Checklists ----

  app.get(CHECKLISTS, async (c) => {
    const me = requireMember(c);
    const checklists = await listIssueChecklists(c.get("deps").db, me, param(c, "issueId"));
    return c.json({ checklists });
  });

  app.post(CHECKLISTS, async (c) => {
    const me = requireMember(c);
    const input = await readJson(c, createChecklistBody);
    const checklist = await createIssueChecklist(c.get("deps"), me, param(c, "issueId"), input);
    return c.json({ checklist }, 201);
  });

  app.patch(CHECKLIST, async (c) => {
    const me = requireMember(c);
    const patch = await readJson(c, updateChecklistBody);
    const checklist = await updateIssueChecklist(
      c.get("deps"),
      me,
      param(c, "issueId"),
      param(c, "checklistId"),
      patch,
    );
    return c.json({ checklist });
  });

  app.delete(CHECKLIST, async (c) => {
    const me = requireMember(c);
    await deleteIssueChecklist(c.get("deps"), me, param(c, "issueId"), param(c, "checklistId"));
    return c.body(null, 204);
  });

  // ---- Checklist items ----

  app.post(`${CHECKLIST}/items`, async (c) => {
    const me = requireMember(c);
    const input = await readJson(c, createItemBody);
    const item = await createIssueChecklistItem(
      c.get("deps"),
      me,
      param(c, "issueId"),
      param(c, "checklistId"),
      input,
    );
    return c.json({ item }, 201);
  });

  app.patch(`${CHECKLIST}/items/:itemId`, async (c) => {
    const me = requireMember(c);
    const patch = await readJson(c, updateItemBody);
    const item = await updateIssueChecklistItem(
      c.get("deps"),
      me,
      param(c, "issueId"),
      param(c, "checklistId"),
      param(c, "itemId"),
      patch,
    );
    return c.json({ item });
  });

  app.delete(`${CHECKLIST}/items/:itemId`, async (c) => {
    const me = requireMember(c);
    await deleteIssueChecklistItem(
      c.get("deps"),
      me,
      param(c, "issueId"),
      param(c, "checklistId"),
      param(c, "itemId"),
    );
    return c.body(null, 204);
  });

  // ---- Work tags ----

  app.get(WORK_TAGS, async (c) => {
    const me = requireMember(c);
    const { projectId } = readQuery(c, listTagsQuery);
    const tags = await listWorkTags(c.get("deps").db, me, projectId ? { projectId } : {});
    return c.json({ tags });
  });

  app.post(WORK_TAGS, async (c) => {
    const me = requireMember(c);
    const input = await readJson(c, createTagBody);
    const tag = await createWorkTag(c.get("deps"), me, input);
    return c.json({ tag }, 201);
  });

  app.delete(`${WORK_TAGS}/:tagId`, async (c) => {
    const me = requireMember(c);
    await deleteWorkTag(c.get("deps"), me, param(c, "tagId"));
    return c.body(null, 204);
  });
}
