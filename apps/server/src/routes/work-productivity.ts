// Human productivity endpoints over HTTP: My Work, atomic bulk task actions, and project/task templates.
import {
  type BulkUpdateIssuesInput,
  PROJECT_TONES,
  type WorkTemplateApplyInput,
  type WorkTemplateInput,
  type WorkTemplatePatch,
  type WorkTemplatePayload,
} from "@vanr/contract";
import type { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../context";
import { param, readJson, readQuery } from "../http";
import { PRIORITIES } from "../issue-ai";
import { STAGES } from "../issues";
import { BULK_UPDATE_MAX, bulkUpdateIssues, getMyWork } from "../work-queries";
import {
  applyWorkTemplate,
  createWorkTemplate,
  deleteWorkTemplate,
  listWorkTemplates,
  MAX_TEMPLATE_CHECKLIST_ITEMS_TOTAL,
  MAX_TEMPLATE_TASKS,
  MAX_TEMPLATE_TOTAL_ISSUES,
  updateWorkTemplate,
} from "../work-templates";
import { requireMember, WORKSPACE } from "../workspace-scope";

const WORK_TEMPLATES = `${WORKSPACE}/work-templates`;
const WORK_TEMPLATE = `${WORK_TEMPLATES}/:templateId`;

const id64 = z.string().min(1).max(64);
const tone = z.enum(PROJECT_TONES);
const visibility = z.enum(["workspace", "sector", "private"]);
const viewType = z.enum(["list", "board", "calendar", "timeline"]);
const templateKind = z.enum(["project", "task"]);
const isoDate = z.iso.date();
const labelList = z.array(z.string().trim().min(1).max(40)).max(20);

const myWorkQuery = z.object({
  today: isoDate.optional(),
});

const bulkUpdateBody = z
  .object({
    issueIds: z.array(id64).min(1).max(BULK_UPDATE_MAX),
    columnId: id64.optional(),
    projectId: id64.nullable().optional(),
    assigneeId: id64.nullable().optional(),
    priority: z.enum(PRIORITIES).optional(),
    startDate: isoDate.nullable().optional(),
    dueDate: isoDate.nullable().optional(),
    archived: z.boolean().optional(),
    labelsAdd: labelList.optional(),
    labelsRemove: labelList.optional(),
  })
  .strict() satisfies z.ZodType<BulkUpdateIssuesInput>;

const templateChecklistSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    items: z.array(z.string().trim().min(1).max(300)).max(50),
  })
  .strict();

const templateStatusSchema = z
  .object({
    name: z.string().trim().min(1).max(40),
    stage: z.enum(STAGES),
    color: tone.nullable().optional(),
  })
  .strict();

const templateSubtaskSchema = z
  .object({
    title: z.string().trim().min(1).max(300),
    description: z.string().max(50_000).optional(),
    priority: z.enum(PRIORITIES).optional(),
  })
  .strict();

const templateTaskSchema = z
  .object({
    title: z.string().trim().min(1).max(300),
    description: z.string().max(50_000).optional(),
    priority: z.enum(PRIORITIES).optional(),
    labels: labelList.optional(),
    statusName: z.string().trim().min(1).max(40).optional(),
    subtasks: z.array(templateSubtaskSchema).max(30).optional(),
    checklists: z.array(templateChecklistSchema).max(20).optional(),
  })
  .strict();

const templatePayloadSchema = z
  .object({
    color: tone.nullable().optional(),
    icon: z.string().trim().min(1).max(64).nullable().optional(),
    defaultView: viewType.optional(),
    statuses: z.array(templateStatusSchema).max(25).optional(),
    tasks: z.array(templateTaskSchema).max(MAX_TEMPLATE_TASKS).optional(),
    task: templateTaskSchema.optional(),
  })
  .strict()
  .superRefine((payload, ctx) => {
    const list = payload.tasks ?? (payload.task ? [payload.task] : []);
    let totalIssues = 0;
    let totalItems = 0;
    for (const t of list) {
      totalIssues += 1 + (t.subtasks?.length ?? 0);
      for (const cl of t.checklists ?? []) totalItems += cl.items.length;
    }
    if (totalIssues > MAX_TEMPLATE_TOTAL_ISSUES) {
      ctx.addIssue({
        code: "custom",
        message: `At most ${MAX_TEMPLATE_TOTAL_ISSUES} tasks and subtasks per template`,
      });
    }
    if (totalItems > MAX_TEMPLATE_CHECKLIST_ITEMS_TOTAL) {
      ctx.addIssue({
        code: "custom",
        message: `At most ${MAX_TEMPLATE_CHECKLIST_ITEMS_TOTAL} checklist items per template`,
      });
    }
  }) satisfies z.ZodType<WorkTemplatePayload>;

const listTemplatesQuery = z.object({
  projectId: id64.optional(),
  kind: templateKind.optional(),
});

const createTemplateBody = z
  .object({
    kind: templateKind,
    name: z.string().trim().min(1).max(120),
    description: z.string().max(4000).nullable().optional(),
    projectId: id64.nullable().optional(),
    payload: templatePayloadSchema,
  })
  .strict() satisfies z.ZodType<WorkTemplateInput>;

const updateTemplateBody = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().max(4000).nullable().optional(),
    payload: templatePayloadSchema.optional(),
  })
  .strict() satisfies z.ZodType<WorkTemplatePatch>;

const applyTemplateBody = z
  .object({
    name: z.string().trim().min(1).max(300).optional(),
    projectId: id64.nullable().optional(),
    sectorId: id64.nullable().optional(),
    visibility: visibility.optional(),
    columnId: id64.nullable().optional(),
  })
  .strict() satisfies z.ZodType<WorkTemplateApplyInput>;

export function registerWorkProductivity(app: Hono<AppEnv>) {
  app.get(`${WORKSPACE}/my-work`, async (c) => {
    const me = requireMember(c);
    const { today } = readQuery(c, myWorkQuery);
    const data = await getMyWork(c.get("deps"), me, today ? { today } : {});
    return c.json(data);
  });

  app.post(`${WORKSPACE}/issues/bulk`, async (c) => {
    const me = requireMember(c);
    const input = await readJson(c, bulkUpdateBody);
    const result = await bulkUpdateIssues(c.get("deps"), me, input);
    return c.json(result);
  });

  app.get(WORK_TEMPLATES, async (c) => {
    const me = requireMember(c);
    const { projectId, kind } = readQuery(c, listTemplatesQuery);
    const templates = await listWorkTemplates(c.get("deps").db, me, {
      ...(projectId ? { projectId } : {}),
      ...(kind ? { kind } : {}),
    });
    return c.json({ templates });
  });

  app.post(WORK_TEMPLATES, async (c) => {
    const me = requireMember(c);
    const input = await readJson(c, createTemplateBody);
    const template = await createWorkTemplate(c.get("deps"), me, input);
    return c.json({ template }, 201);
  });

  app.patch(WORK_TEMPLATE, async (c) => {
    const me = requireMember(c);
    const patch = await readJson(c, updateTemplateBody);
    const template = await updateWorkTemplate(c.get("deps"), me, param(c, "templateId"), patch);
    return c.json({ template });
  });

  app.delete(WORK_TEMPLATE, async (c) => {
    const me = requireMember(c);
    await deleteWorkTemplate(c.get("deps"), me, param(c, "templateId"));
    return c.body(null, 204);
  });

  app.post(`${WORK_TEMPLATE}/apply`, async (c) => {
    const me = requireMember(c);
    const input = await readJson(c, applyTemplateBody);
    const result = await applyWorkTemplate(c.get("deps"), me, param(c, "templateId"), input);
    return c.json(result, 201);
  });
}
