// Human project management: projects, members, checklists, links, tags, templates, my work and bulk actions.

import type { Issue, IssueColumn, IssuePriority, IssueStage } from "./issues.ts";

export const PROJECT_TONES = ["teal", "cobalt", "amber", "rose", "violet", "moss", "clay", "ink"] as const;

export type ProjectTone = "amber" | "clay" | "cobalt" | "ink" | "moss" | "rose" | "teal" | "violet";

export type ProjectVisibility = "private" | "sector" | "workspace";

export type ProjectViewType = "board" | "calendar" | "list" | "timeline";

export type ProjectMemberRole = "editor" | "manager" | "viewer";

export type ProjectStatus = IssueColumn;

export interface Project {
  id: string;
  archivedAt: string | null;
  color: ProjectTone;
  createdAt: string;
  createdBy: string | null;
  defaultView: ProjectViewType;
  description: string | null;
  icon: string | null;
  name: string;
  openIssueCount?: number;
  position: number;
  sectorId: string | null;
  statuses?: ProjectStatus[];
  updatedAt: string;
  visibility: ProjectVisibility;
}

export interface ProjectInput {
  color?: ProjectTone;
  defaultView?: ProjectViewType;
  description?: string | null;
  icon?: string | null;
  name: string;
  position?: number;
  sectorId?: string | null;
  visibility?: ProjectVisibility;
}

export interface ProjectPatch {
  archived?: boolean;
  color?: ProjectTone;
  defaultView?: ProjectViewType;
  description?: string | null;
  icon?: string | null;
  name?: string;
  position?: number;
  sectorId?: string | null;
  visibility?: ProjectVisibility;
}

export interface ProjectMember {
  createdAt: string;
  handle?: string;
  name?: string;
  projectId: string;
  role: ProjectMemberRole;
  userId: string;
}

export interface ProjectMemberInput {
  role?: ProjectMemberRole;
  userId: string;
}

export interface ProjectMemberPatch {
  role: ProjectMemberRole;
}

export interface IssueChecklistItem {
  id: string;
  assigneeId: string | null;
  checklistId: string;
  createdAt: string;
  done: boolean;
  dueDate: string | null;
  position: number;
  title: string;
  updatedAt: string;
}

export interface IssueChecklist {
  id: string;
  createdAt: string;
  issueId: string;
  items: IssueChecklistItem[];
  position: number;
  title: string;
  updatedAt: string;
}

export interface IssueChecklistInput {
  position?: number;
  title: string;
}

export interface IssueChecklistPatch {
  position?: number;
  title?: string;
}

export interface IssueChecklistItemInput {
  assigneeId?: string | null;
  done?: boolean;
  dueDate?: string | null;
  position?: number;
  title: string;
}

export interface IssueChecklistItemPatch {
  assigneeId?: string | null;
  done?: boolean;
  dueDate?: string | null;
  position?: number;
  title?: string;
}

export type IssueLinkKind = "base" | "base_row" | "url" | "wiki_page";

export interface IssueLinkMeta {
  databaseId?: string;
  slug?: string;
  tableId?: string;
}

export interface IssueLink {
  id: string;
  createdAt: string;
  createdBy: string | null;
  issueId: string;
  label: string | null;
  targetId: string | null;
  targetKind: IssueLinkKind;
  targetMeta: IssueLinkMeta | null;
  url: string | null;
}

export interface IssueLinkInput {
  label?: string | null;
  targetId?: string | null;
  targetKind: IssueLinkKind;
  targetMeta?: IssueLinkMeta | null;
  url?: string | null;
}

export interface WorkTag {
  id: string;
  color: ProjectTone;
  createdAt: string;
  name: string;
  projectId: string | null;
}

export interface WorkTagInput {
  color?: ProjectTone;
  name: string;
  projectId?: string | null;
}

export type WorkTemplateKind = "project" | "task";

export interface WorkTemplateChecklist {
  items: string[];
  title: string;
}

export interface WorkTemplateStatus {
  color?: ProjectTone | null;
  name: string;
  stage: IssueStage;
}

export interface WorkTemplateTask {
  checklists?: WorkTemplateChecklist[];
  description?: string;
  labels?: string[];
  priority?: IssuePriority;
  statusName?: string;
  subtasks?: { description?: string; priority?: IssuePriority; title: string }[];
  title: string;
}

export interface WorkTemplatePayload {
  color?: ProjectTone | null;
  defaultView?: ProjectViewType;
  icon?: string | null;
  statuses?: WorkTemplateStatus[];
  task?: WorkTemplateTask;
  tasks?: WorkTemplateTask[];
}

export interface WorkTemplate {
  id: string;
  createdAt: string;
  createdBy: string | null;
  description: string | null;
  kind: WorkTemplateKind;
  name: string;
  payload: WorkTemplatePayload;
  projectId: string | null;
  updatedAt: string;
}

export interface WorkTemplateInput {
  description?: string | null;
  kind: WorkTemplateKind;
  name: string;
  payload: WorkTemplatePayload;
  projectId?: string | null;
}

export interface WorkTemplatePatch {
  description?: string | null;
  name?: string;
  payload?: WorkTemplatePayload;
}

export interface WorkTemplateApplyInput {
  columnId?: string | null;
  name?: string;
  projectId?: string | null;
  sectorId?: string | null;
  visibility?: ProjectVisibility;
}

export interface WorkTemplateApplyResult {
  issueId?: string;
  projectId?: string;
}

export interface MyWorkResponse {
  noDate: Issue[];
  overdue: Issue[];
  today: Issue[];
  upcoming: Issue[];
}

export interface BulkUpdateIssuesInput {
  archived?: boolean;
  assigneeId?: string | null;
  columnId?: string;
  dueDate?: string | null;
  issueIds: string[];
  labelsAdd?: string[];
  labelsRemove?: string[];
  priority?: IssuePriority;
  projectId?: string | null;
  startDate?: string | null;
}

export interface BulkUpdateIssuesResult {
  updatedIds: string[];
}
