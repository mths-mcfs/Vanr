import { can, type Role } from "@vanr/contract";

export interface FakeReadinessState {
  aiReady: boolean;
  hasActiveCredential: boolean;
  hasPrimaryCredential: boolean;
  principalModelCompatible: boolean;
  issue: "no_credential" | "no_primary_credential" | "incompatible_principal_model" | null;
}

export interface FakeOverviewSource {
  mailProvider: "file" | "resend";
  readiness: Map<string, FakeReadinessState>;
  state: { members: readonly { workspaceId: string }[] };
  agents: readonly { workspaceId: string }[];
  approvals: Map<string, string[]>;
}

export function buildFakeOverview(
  source: FakeOverviewSource,
  scope: { workspaceId: string; user: { id: string } },
  role: Role,
) {
  const { workspaceId, user } = scope;
  const custom = source.readiness.get(workspaceId);
  const canManageCredentials = can(role, "manage_credentials");
  const rawIssue = custom?.issue ?? null;
  return {
    people: source.state.members.filter((row) => row.workspaceId === workspaceId).length,
    agents: source.agents.filter((row) => row.workspaceId === workspaceId).length,
    myApprovalQueue: (source.approvals.get(workspaceId) ?? []).filter((id) => id === user.id).length,
    budgetSpentPct: can(role, "view_usage") ? (workspaceId === "workspace_birchwood" ? 38 : 0) : null,
    readiness: {
      mailProvider: can(role, "configure") ? source.mailProvider : null,
      aiReady: custom?.aiReady ?? true,
      hasActiveCredential: canManageCredentials ? (custom?.hasActiveCredential ?? true) : null,
      hasPrimaryCredential: canManageCredentials ? (custom?.hasPrimaryCredential ?? true) : null,
      principalModelCompatible: custom?.principalModelCompatible ?? true,
      issue: rawIssue === "no_primary_credential" && !canManageCredentials ? "no_credential" : rawIssue,
    },
  };
}
