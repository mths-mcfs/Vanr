// The people of the workspace and their roles. Whoever may manage members also invites by email,
// sees the invitations still open, changes roles and removes people; nobody changes their own role
// here, and only an owner touches another owner.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { BatchInviteResult, Member, Role } from "@vanr/contract";
import {
  Avatar,
  Button,
  Callout,
  ConfirmDialog,
  Dialog,
  DialogContent,
  Field,
  Group,
  Icon,
  IdentityRow,
  Input,
  Row,
  Select,
  SelectItem,
} from "@vanr/ui";
import { Copy } from "lucide-react";
import { useState } from "react";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { useSession } from "../../../session/react.tsx";
import {
  EditDialog,
  SectionError,
  SectionLoading,
  useOutcome,
  useWorkspaceAccess,
  useWorkspaceSummary,
  WorkspaceTile,
} from "./shared.tsx";

export function MembersSection() {
  const t = useMessages("settings");
  const { workspaceId, may } = useWorkspaceAccess();
  const workspace = useWorkspaceSummary();
  const members = useApiQuery("listMembers", { workspaceId });
  const [inviting, setInviting] = useState(false);
  const manage = may("manage_members");
  return (
    <>
      <Group>
        <IdentityRow
          tile={<WorkspaceTile name={workspace.name} logo={workspace.logo} />}
          name={workspace.name}
          nameAs="h3"
          {...(members.data !== undefined && {
            description: t("members.count", { count: members.data.length }),
          })}
          trailing={
            manage ? (
              <Button variant="primary" onClick={() => setInviting(true)}>
                {t("members.inviteOpen")}
              </Button>
            ) : undefined
          }
        />
      </Group>
      <MemberList manage={manage} />
      {manage && <PendingInvitations />}
      {inviting && <InviteDialog onClose={() => setInviting(false)} />}
    </>
  );
}

/** The roles the caller may give: owner only by an owner. */
function useGivableRoles(): readonly Role[] {
  const { may } = useWorkspaceAccess();
  return may("manage_owners") ? ["member", "admin", "owner"] : ["member", "admin"];
}

/** The most addresses one invitation round takes (the server's limit). */
export const INVITE_MAX = 100;

/** The addresses typed, split on spaces, commas or semicolons, lowercased and each one once. */
export function parseEmails(text: string): string[] {
  const seen = new Set<string>();
  for (const part of text.split(/[\s,;]+/)) {
    const address = part.trim().toLowerCase();
    if (address !== "") seen.add(address);
  }
  return [...seen];
}

/** Invites a round of addresses; the dialog stays open on what happened to each, with its link. */
function InviteDialog({ onClose }: { onClose: () => void }) {
  const t = useMessages("settings");
  const { workspaceId } = useWorkspaceAccess();
  const roles = useGivableRoles();
  const outcome = useOutcome();
  const describe = useErrorMessage("settings");
  const [text, setText] = useState("");
  const [role, setRole] = useState<Role>("member");
  const [results, setResults] = useState<readonly BatchInviteResult[] | null>(null);
  const invite = useApiMutation("createInvitationBulk", {
    invalidates: () => [{ method: "listInvitations", args: { workspaceId } }],
  });
  const emails = parseEmails(text);
  const tooMany = emails.length > INVITE_MAX;

  const submit = () => {
    const typed = text;
    invite.mutate(
      { workspaceId, body: { emails, role } },
      {
        onSuccess: (answer) => {
          setResults(answer);
          // Addresses typed while this was sending stay for the next round.
          setText((current) => (current === typed ? "" : current));
          const sent = answer.filter((result) => result.status === "invited").length;
          if (sent > 0) outcome.done(t("members.invited", { count: sent }));
        },
      },
    );
  };

  return (
    <EditDialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={t("members.inviteHeading")}
      formLabel={t("members.inviteHeading")}
      size="md"
      onSubmit={submit}
      submitLabel={t("members.invite", { count: Math.max(emails.length, 1) })}
      saving={invite.isPending}
      invalid={emails.length === 0 || tooMany}
      error={invite.isError ? { title: t("members.inviteFailed"), body: describe(invite.error) } : undefined}
      after={results !== null && !invite.isError && <InviteResults results={results} />}
    >
      <Field
        label={t("members.emails")}
        hint={t("members.emailsHint", { max: INVITE_MAX })}
        error={tooMany ? t("members.tooMany", { max: INVITE_MAX }) : undefined}
      >
        <Input
          value={text}
          autoComplete="off"
          spellCheck={false}
          inputMode="email"
          onChange={(event) => setText(event.target.value)}
        />
      </Field>
      <Field label={t("members.role")}>
        <Select value={role} onValueChange={(next) => setRole(roleOf(next))}>
          {roles.map((option) => (
            <SelectItem key={option} value={option}>
              {t(`role.${option}`)}
            </SelectItem>
          ))}
        </Select>
      </Field>
    </EditDialog>
  );
}

/** What happened to each address: the link of each invitation sent, or why none was. */
function InviteResults({ results }: { results: readonly BatchInviteResult[] }) {
  const t = useMessages("settings");
  const outcome = useOutcome();
  const sent = results.filter((result) => result.status === "invited");
  return (
    <Callout
      tone={sent.length === results.length ? "success" : "warning"}
      title={t("members.resultTitle", { count: sent.length })}
    >
      <ul className="invite-results" aria-label={t("members.results")}>
        {results.map((result) => (
          <li key={result.email}>
            <span>{t(`members.result.${result.status}`, { email: result.email })}</span>
            {result.url !== undefined && (
              <span className="invite-results__link">
                <code className="invite-link">{result.url}</code>
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<Icon icon={Copy} size="sm" />}
                  aria-label={t("members.copyFor", { email: result.email })}
                  onClick={() =>
                    void navigator.clipboard
                      ?.writeText(result.url ?? "")
                      .then(() => outcome.done(t("members.copied")))
                  }
                />
              </span>
            )}
          </li>
        ))}
      </ul>
    </Callout>
  );
}

const ROLES: readonly Role[] = ["member", "admin", "owner"];
const roleOf = (value: string): Role => ROLES.find((role) => role === value) ?? "member";

function MemberList({ manage }: { manage: boolean }) {
  const t = useMessages("settings");
  const { workspaceId, may } = useWorkspaceAccess();
  const { me } = useSession();
  const outcome = useOutcome();
  const members = useApiQuery("listMembers", { workspaceId });
  const [open, setOpen] = useState<string | null>(null);
  const [removing, setRemoving] = useState<Member | null>(null);
  const remove = useApiMutation("deleteMember", {
    invalidates: () => [
      { method: "listMembers", args: { workspaceId } },
      { method: "getPeople", args: { workspaceId } },
      { method: "getOverview", args: { workspaceId } },
    ],
  });

  if (members.isPending) return <SectionLoading />;
  if (members.isError) {
    return (
      <SectionError
        title={t("members.failed")}
        error={members.error}
        onRetry={() => void members.refetch()}
      />
    );
  }
  const changeable = (member: Member) =>
    manage && member.userId !== me?.user.id && (member.role !== "owner" || may("manage_owners"));
  const opened = members.data.find((member) => member.userId === open);

  return (
    <>
      <Group label={t("members.list")}>
        {members.data.map((member) => (
          <Row
            key={member.userId}
            leading={
              <Avatar
                aria-hidden
                name={member.name}
                src={member.avatarUrl ?? member.image ?? undefined}
                size="lg"
              />
            }
            title={
              <>
                {member.name}
                {member.userId === me?.user.id && <span className="settings-you"> {t("members.you")}</span>}
              </>
            }
            detail={`@${member.handle} · ${member.email}`}
            value={t(`role.${member.role}`)}
            {...(changeable(member) && { onClick: () => setOpen(member.userId), trailing: "chevron" })}
          />
        ))}
      </Group>
      {opened !== undefined && (
        <MemberDialog
          member={opened}
          onClose={() => setOpen(null)}
          onRemove={() => {
            setOpen(null);
            setRemoving(opened);
          }}
        />
      )}
      {removing !== null && (
        <ConfirmDialog
          open
          onOpenChange={(next) => {
            if (!next) setRemoving(null);
          }}
          title={t("members.removeTitle", { name: removing.name })}
          description={t("members.removeBody")}
          confirmLabel={t("members.removeAction")}
          cancelLabel={t("members.keep")}
          tone="danger"
          confirming={remove.isPending}
          onConfirm={() =>
            remove.mutate(
              { workspaceId, memberId: removing.userId },
              {
                onSuccess: () => {
                  outcome.done(t("members.removed", { name: removing.name }));
                  setRemoving(null);
                },
                onError: outcome.failed,
              },
            )
          }
        />
      )}
    </>
  );
}

/** One person: their role, applied as soon as it is chosen, and the way out of the workspace. */
function MemberDialog({
  member,
  onClose,
  onRemove,
}: {
  member: Member;
  onClose: () => void;
  onRemove: () => void;
}) {
  const t = useMessages("settings");
  const common = useMessages("common");
  const { workspaceId } = useWorkspaceAccess();
  const roles = useGivableRoles();
  const outcome = useOutcome();
  const changeRole = useApiMutation("updateMember", {
    invalidates: () => [
      { method: "listMembers", args: { workspaceId } },
      { method: "getPeople", args: { workspaceId } },
      { method: "getOverview", args: { workspaceId } },
    ],
  });
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent
        size="sm"
        title={member.name}
        description={`@${member.handle} · ${member.email}`}
        closeLabel={common("action.close")}
        footer={
          <>
            <Button
              variant="quiet"
              className="settings-remove"
              aria-label={t("members.remove", { name: member.name })}
              onClick={onRemove}
            >
              {t("members.removeAction")}
            </Button>
            <Button variant="quiet" onClick={onClose}>
              {common("action.close")}
            </Button>
          </>
        }
      >
        <Field label={t("members.role")}>
          <Select
            aria-label={t("members.changeRole", { name: member.name })}
            value={member.role}
            disabled={changeRole.isPending}
            onValueChange={(next) => {
              const role = roleOf(next);
              changeRole.mutate(
                { workspaceId, memberId: member.userId, body: { role } },
                {
                  onSuccess: () =>
                    outcome.done(t("members.roleChanged", { name: member.name, role: t(`role.${role}`) })),
                  onError: outcome.failed,
                },
              );
            }}
          >
            {roles.map((option) => (
              <SelectItem key={option} value={option}>
                {t(`role.${option}`)}
              </SelectItem>
            ))}
          </Select>
        </Field>
      </DialogContent>
    </Dialog>
  );
}

function PendingInvitations() {
  const t = useMessages("settings");
  const { workspaceId, may } = useWorkspaceAccess();
  const outcome = useOutcome();
  const invitations = useApiQuery("listInvitations", { workspaceId });
  const revoke = useApiMutation("deleteInvitation", {
    invalidates: () => [{ method: "listInvitations", args: { workspaceId } }],
  });

  if (invitations.isPending) return <SectionLoading />;
  if (invitations.isError) {
    return (
      <SectionError
        title={t("members.pendingFailed")}
        error={invitations.error}
        onRetry={() => void invitations.refetch()}
      />
    );
  }
  // The group appears only while some invitation is open.
  if (invitations.data.length === 0) return null;
  return (
    <Group label={t("members.pending")}>
      {invitations.data.map((invitation) => {
        const who = invitation.email ?? t("members.byLink");
        return (
          <Row
            key={invitation.id}
            title={who}
            value={t(`role.${invitation.role}`)}
            trailing={
              // The server's rule: only an owner withdraws an invitation to be an owner.
              invitation.role !== "owner" || may("manage_owners") ? (
                <Button
                  size="sm"
                  variant="quiet"
                  aria-label={t("members.withdrawOf", { who })}
                  loading={revoke.isPending && revoke.variables?.invitationId === invitation.id}
                  onClick={() =>
                    revoke.mutate(
                      { workspaceId, invitationId: invitation.id },
                      {
                        onSuccess: () => outcome.done(t("members.withdrawn", { who })),
                        onError: outcome.failed,
                      },
                    )
                  }
                >
                  {t("members.withdraw")}
                </Button>
              ) : undefined
            }
          />
        );
      })}
    </Group>
  );
}
