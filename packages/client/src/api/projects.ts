// Projects, project members, and custom per-project statuses.
import type * as T from "@vanr/contract";
import * as C from "../contract-schemas.ts";
import { endpoint as e, NOTHING } from "../endpoint.ts";
import * as s from "../schema.ts";

const W = "/api/v1/workspaces/:workspaceId/projects" as const;
const P = `${W}/:projectId` as const;
const One = s.field("project", C.Project);
const Members = s.field("members", s.array(C.ProjectMember));
const Member = s.field("member", C.ProjectMember);
const Statuses = s.field("statuses", s.array(C.ProjectStatus));

export const projects = {
  listProjects: e("GET", W, s.field("projects", s.array(C.Project))).query<{
    sectorId?: string;
    includeArchived?: boolean;
  }>(),
  createProject: e("POST", W, One).body<T.ProjectInput>(),
  getProject: e("GET", P, One),
  updateProject: e("PATCH", P, One).body<T.ProjectPatch>(),
  deleteProject: e("DELETE", P, NOTHING),

  listProjectMembers: e("GET", `${P}/members`, Members),
  addProjectMember: e("POST", `${P}/members`, Member).body<T.ProjectMemberInput>(),
  updateProjectMember: e("PATCH", `${P}/members/:userId`, Member).body<T.ProjectMemberPatch>(),
  removeProjectMember: e("DELETE", `${P}/members/:userId`, NOTHING),

  listProjectStatuses: e("GET", `${P}/statuses`, Statuses),
  createProjectStatus: e("POST", `${P}/statuses`, Statuses).body<T.IssueColumnInput>(),
  updateProjectStatus: e("PATCH", `${P}/statuses/:statusId`, Statuses).body<T.IssueColumnPatch>(),
  deleteProjectStatus: e("DELETE", `${P}/statuses/:statusId`, Statuses).query<{ moveTo?: string }>(),
};
