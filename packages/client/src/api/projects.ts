// Projects, project members, custom per-project statuses, checklists, tags, My Work, bulk actions, and templates.
import type * as T from "@vanr/contract";
import * as C from "../contract-schemas.ts";
import { endpoint as e, NOTHING } from "../endpoint.ts";
import * as s from "../schema.ts";

const W = "/api/v1/workspaces/:workspaceId/projects" as const;
const P = `${W}/:projectId` as const;
const IC = "/api/v1/workspaces/:workspaceId/issues/:issueId/checklists" as const;
const IL = "/api/v1/workspaces/:workspaceId/issues/:issueId/links" as const;
const WT = "/api/v1/workspaces/:workspaceId/work-tags" as const;
const WTP = "/api/v1/workspaces/:workspaceId/work-templates" as const;
const One = s.field("project", C.Project);
const Members = s.field("members", s.array(C.ProjectMember));
const Member = s.field("member", C.ProjectMember);
const Statuses = s.field("statuses", s.array(C.ProjectStatus));
const Checklist = s.field("checklist", C.IssueChecklist);
const Checklists = s.field("checklists", s.array(C.IssueChecklist));
const ChecklistItem = s.field("item", C.IssueChecklistItem);
const Link = s.field("link", C.IssueLink);
const Links = s.field("links", s.array(C.IssueLink));
const Tag = s.field("tag", C.WorkTag);
const Tags = s.field("tags", s.array(C.WorkTag));
const Template = s.field("template", C.WorkTemplate);
const Templates = s.field("templates", s.array(C.WorkTemplate));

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

  listIssueChecklists: e("GET", IC, Checklists),
  createIssueChecklist: e("POST", IC, Checklist).body<T.IssueChecklistInput>(),
  updateIssueChecklist: e("PATCH", `${IC}/:checklistId`, Checklist).body<T.IssueChecklistPatch>(),
  deleteIssueChecklist: e("DELETE", `${IC}/:checklistId`, NOTHING),
  createIssueChecklistItem: e(
    "POST",
    `${IC}/:checklistId/items`,
    ChecklistItem,
  ).body<T.IssueChecklistItemInput>(),
  updateIssueChecklistItem: e(
    "PATCH",
    `${IC}/:checklistId/items/:itemId`,
    ChecklistItem,
  ).body<T.IssueChecklistItemPatch>(),
  deleteIssueChecklistItem: e("DELETE", `${IC}/:checklistId/items/:itemId`, NOTHING),

  listIssueLinks: e("GET", IL, Links),
  createIssueLink: e("POST", IL, Link).body<T.IssueLinkInput>(),
  deleteIssueLink: e("DELETE", `${IL}/:linkId`, NOTHING),

  listWorkTags: e("GET", WT, Tags).query<{ projectId?: string }>(),
  createWorkTag: e("POST", WT, Tag).body<T.WorkTagInput>(),
  deleteWorkTag: e("DELETE", `${WT}/:tagId`, NOTHING),

  getMyWork: e("GET", "/api/v1/workspaces/:workspaceId/my-work", C.MyWorkResponse).query<{
    today?: string;
  }>(),
  bulkUpdateIssues: e(
    "POST",
    "/api/v1/workspaces/:workspaceId/issues/bulk",
    C.BulkUpdateIssuesResult,
  ).body<T.BulkUpdateIssuesInput>(),

  listWorkTemplates: e("GET", WTP, Templates).query<{ projectId?: string; kind?: T.WorkTemplateKind }>(),
  createWorkTemplate: e("POST", WTP, Template).body<T.WorkTemplateInput>(),
  updateWorkTemplate: e("PATCH", `${WTP}/:templateId`, Template).body<T.WorkTemplatePatch>(),
  deleteWorkTemplate: e("DELETE", `${WTP}/:templateId`, NOTHING),
  applyWorkTemplate: e(
    "POST",
    `${WTP}/:templateId/apply`,
    C.WorkTemplateApplyResult,
  ).body<T.WorkTemplateApplyInput>(),
};
