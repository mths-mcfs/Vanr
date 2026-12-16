// Projects over HTTP: CRUD, members of restricted projects, and custom per-project statuses.
import {
  type IssueColumnInput,
  type IssueColumnPatch,
  PROJECT_TONES,
  type ProjectInput,
  type ProjectMemberInput,
  type ProjectMemberPatch,
  type ProjectPatch,
} from "@vanr/contract";
import type { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../context";
import { param, readJson, readQuery } from "../http";
import { STAGES } from "../issues";
import {
  addProjectMember,
  createProject,
  createProjectStatus,
  deleteProject,
  deleteProjectStatus,
  getProjectDetail,
  listProjectMembers,
  listProjectStatuses,
  listProjects,
  removeProjectMember,
  updateProject,
  updateProjectMember,
  updateProjectStatus,
} from "../projects";
import { requireMember, WORKSPACE } from "../workspace-scope";

const PROJECTS = `${WORKSPACE}/projects`;
const PROJECT = `${PROJECTS}/:projectId`;

const id64 = z.string().min(1).max(64);
const tone = z.enum(PROJECT_TONES);
const visibility = z.enum(["workspace", "sector", "private"]);
const viewType = z.enum(["list", "board", "calendar", "timeline"]);
const memberRole = z.enum(["manager", "editor", "viewer"]);
const position = z.number().finite().min(-1e12).max(1e12);
const projectName = z.string().trim().min(1).max(120);
const projectDescription = z.string().max(4000);
const projectIcon = z.string().trim().min(1).max(64);

const createProjectBody = z
  .object({
    name: projectName,
    description: projectDescription.nullable().optional(),
    color: tone.optional(),
    icon: projectIcon.nullable().optional(),
    sectorId: id64.nullable().optional(),
    visibility: visibility.optional(),
    position: position.optional(),
    defaultView: viewType.optional(),
  })
  .strict() satisfies z.ZodType<ProjectInput>;

const updateProjectBody = z
  .object({
    name: projectName.optional(),
    description: projectDescription.nullable().optional(),
    color: tone.optional(),
    icon: projectIcon.nullable().optional(),
    sectorId: id64.nullable().optional(),
    visibility: visibility.optional(),
    position: position.optional(),
    defaultView: viewType.optional(),
    archived: z.boolean().optional(),
  })
  .strict() satisfies z.ZodType<ProjectPatch>;

const addMemberBody = z
  .object({
    userId: id64,
    role: memberRole.optional(),
  })
  .strict() satisfies z.ZodType<ProjectMemberInput>;

const updateMemberBody = z
  .object({
    role: memberRole,
  })
  .strict() satisfies z.ZodType<ProjectMemberPatch>;

const createStatusBody = z
  .object({
    name: z.string().trim().min(1).max(40),
    stage: z.enum(STAGES),
    color: tone.nullable().optional(),
    afterId: id64.optional(),
  })
  .strict() satisfies z.ZodType<IssueColumnInput>;

const updateStatusBody = z
  .object({
    name: z.string().trim().min(1).max(40).optional(),
    stage: z.enum(STAGES).optional(),
    color: tone.nullable().optional(),
    index: z.number().int().min(0).optional(),
    agentId: id64.nullable().optional(),
  })
  .strict() satisfies z.ZodType<IssueColumnPatch>;

const listProjectsQuery = z.object({
  sectorId: id64.optional(),
  includeArchived: z.enum(["true", "false", "1", "0"]).optional(),
});

const deleteStatusQuery = z.object({
  moveTo: id64.optional(),
});

export function registerProjects(app: Hono<AppEnv>) {
  app.get(PROJECTS, async (c) => {
    const me = requireMember(c);
    const { sectorId, includeArchived } = readQuery(c, listProjectsQuery);
    const projects = await listProjects(c.get("deps").db, me, {
      ...(sectorId ? { sectorId } : {}),
      includeArchived: includeArchived === "true" || includeArchived === "1",
    });
    return c.json({ projects });
  });

  app.post(PROJECTS, async (c) => {
    const me = requireMember(c);
    const input = await readJson(c, createProjectBody);
    const created = await createProject(c.get("deps"), me, input);
    return c.json(created, 201);
  });

  app.get(PROJECT, async (c) => {
    const me = requireMember(c);
    const detail = await getProjectDetail(c.get("deps").db, me, param(c, "projectId"));
    return c.json(detail);
  });

  app.patch(PROJECT, async (c) => {
    const me = requireMember(c);
    const patch = await readJson(c, updateProjectBody);
    const updated = await updateProject(c.get("deps"), me, param(c, "projectId"), patch);
    return c.json(updated);
  });

  app.delete(PROJECT, async (c) => {
    const me = requireMember(c);
    await deleteProject(c.get("deps"), me, param(c, "projectId"));
    return c.body(null, 204);
  });

  // ---- Members ----

  app.get(`${PROJECT}/members`, async (c) => {
    const me = requireMember(c);
    const members = await listProjectMembers(c.get("deps").db, me, param(c, "projectId"));
    return c.json({ members });
  });

  app.post(`${PROJECT}/members`, async (c) => {
    const me = requireMember(c);
    const input = await readJson(c, addMemberBody);
    const member = await addProjectMember(c.get("deps"), me, param(c, "projectId"), input);
    return c.json({ member }, 201);
  });

  app.patch(`${PROJECT}/members/:userId`, async (c) => {
    const me = requireMember(c);
    const { role } = await readJson(c, updateMemberBody);
    const member = await updateProjectMember(
      c.get("deps"),
      me,
      param(c, "projectId"),
      param(c, "userId"),
      role,
    );
    return c.json({ member });
  });

  app.delete(`${PROJECT}/members/:userId`, async (c) => {
    const me = requireMember(c);
    await removeProjectMember(c.get("deps"), me, param(c, "projectId"), param(c, "userId"));
    return c.body(null, 204);
  });

  // ---- Statuses ----

  app.get(`${PROJECT}/statuses`, async (c) => {
    const me = requireMember(c);
    const statuses = await listProjectStatuses(c.get("deps").db, me, param(c, "projectId"));
    return c.json({ statuses });
  });

  app.post(`${PROJECT}/statuses`, async (c) => {
    const me = requireMember(c);
    const input = await readJson(c, createStatusBody);
    const result = await createProjectStatus(c.get("deps"), me, param(c, "projectId"), input);
    return c.json(result, 201);
  });

  app.patch(`${PROJECT}/statuses/:statusId`, async (c) => {
    const me = requireMember(c);
    const input = await readJson(c, updateStatusBody);
    const result = await updateProjectStatus(
      c.get("deps"),
      me,
      param(c, "projectId"),
      param(c, "statusId"),
      input,
    );
    return c.json(result);
  });

  app.delete(`${PROJECT}/statuses/:statusId`, async (c) => {
    const me = requireMember(c);
    const { moveTo } = readQuery(c, deleteStatusQuery);
    const statuses = await deleteProjectStatus(
      c.get("deps"),
      me,
      param(c, "projectId"),
      param(c, "statusId"),
      moveTo,
    );
    return c.json({ statuses });
  });
}
