// The sector's people, a sub-view of its page: each with their role, a lead runs the sector and a member
// works in it. Its lead or an admin adds people from the workspace, changes a role or takes someone out,
// after a confirmation. Each row keeps its own change and its own error. An archived sector takes no new
// person and no role change; taking someone out still works there, as on the server. Only the sector's
// members and the workspace's admins see who is in it: anyone else is told so.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { SectorMember, SectorMemberRole } from "@vanr/contract";
import {
  Avatar,
  Button,
  Callout,
  ConfirmDialog,
  Field,
  Group,
  GroupActions,
  Row,
  Select,
  SelectItem,
} from "@vanr/ui";
import { type FormEvent, useRef, useState } from "react";
import { useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import type { SectorTabProps } from "./access.ts";
import { isArchived } from "./shared.ts";
import { SheetNote, TabState } from "./TabState.tsx";

const ROLES: readonly SectorMemberRole[] = ["lead", "member"];
const asRole = (value: string): SectorMemberRole => ROLES.find((each) => each === value) ?? "member";

export function PeopleView({ workspaceId, sector, access }: SectorTabProps) {
  const t = useMessages("sectors");
  const members = useApiQuery("listSectorMembers", { workspaceId, sectorId: sector.id });
  const people = useApiQuery("listMembers", { workspaceId });
  const nameOf = (userId: string) => people.data?.find((person) => person.userId === userId)?.name ?? userId;
  const archived = isArchived(sector);
  const label = t("people.title");

  return (
    <>
      <TabState
        query={members}
        label={label}
        failed={t("members.failed")}
        forbidden={t("access.forbidden.body")}
      >
        {(list) =>
          list.length === 0 ? (
            <SheetNote label={label}>{t("members.empty")}</SheetNote>
          ) : (
            <Group label={label} list>
              {[...list]
                .sort(
                  (a, b) => a.role.localeCompare(b.role) || nameOf(a.userId).localeCompare(nameOf(b.userId)),
                )
                .map((member) => (
                  <MemberRow
                    key={member.userId}
                    workspaceId={workspaceId}
                    sectorId={sector.id}
                    member={member}
                    name={nameOf(member.userId)}
                    self={member.userId === access.me}
                    manage={access.manage}
                    archived={archived}
                  />
                ))}
            </Group>
          )
        }
      </TabState>
      {access.manage && !archived && members.data !== undefined && people.data !== undefined && (
        <AddMember
          workspaceId={workspaceId}
          sectorId={sector.id}
          candidates={people.data
            .filter((person) => !members.data.some((member) => member.userId === person.userId))
            .map((person) => ({ id: person.userId, name: person.name }))
            .sort((a, b) => a.name.localeCompare(b.name))}
        />
      )}
    </>
  );
}

function MemberRow({
  workspaceId,
  sectorId,
  member,
  name,
  self,
  manage,
  archived,
}: {
  workspaceId: string;
  sectorId: string;
  member: SectorMember;
  name: string;
  /** The signed-in person's own row: taking themselves out ends their access. */
  self: boolean;
  manage: boolean;
  archived: boolean;
}) {
  const t = useMessages("sectors");
  const common = useMessages("common");
  const describe = useErrorMessage("sectors");
  const [asking, setAsking] = useState(false);
  const removeTrigger = useRef<HTMLButtonElement>(null);
  const changed = () => [{ method: "listSectorMembers" as const, args: { workspaceId, sectorId } }];
  const set = useApiMutation("setSectorMember", { invalidates: changed });
  const remove = useApiMutation("deleteSectorMember", { invalidates: changed });
  const busy = set.isPending || remove.isPending;
  const error = set.error ?? remove.error;
  const doRemove = () => {
    if (busy) return;
    set.reset();
    remove.mutate({ workspaceId, sectorId, userId: member.userId }, { onSettled: () => setAsking(false) });
  };
  return (
    <Row
      leading={<Avatar name={name} size="sm" />}
      title={name}
      {...(error !== null && { detail: describe(error) })}
      {...(!manage && { value: t(`role.${member.role}`) })}
      trailing={
        manage ? (
          <span className="sector-row-tools">
            {archived ? (
              <span>{t(`role.${member.role}`)}</span>
            ) : (
              <Select
                size="sm"
                aria-label={t("members.roleOf", { name })}
                value={member.role}
                disabled={busy}
                onValueChange={(value) => {
                  if (busy) return;
                  remove.reset();
                  set.mutate({ workspaceId, sectorId, userId: member.userId, body: { role: asRole(value) } });
                }}
              >
                {ROLES.map((role) => (
                  <SelectItem key={role} value={role}>
                    {t(`role.${role}`)}
                  </SelectItem>
                ))}
              </Select>
            )}
            <Button
              ref={removeTrigger}
              size="sm"
              variant="quiet"
              aria-label={t("members.removeOf", { name })}
              disabled={busy}
              onClick={() => setAsking(true)}
            >
              {t("members.remove")}
            </Button>
            <ConfirmDialog
              open={asking}
              onOpenChange={(open) => !open && setAsking(false)}
              title={t("members.remove.title", { name })}
              description={t(self ? "members.remove.self" : "members.remove.body")}
              confirmLabel={t("members.remove")}
              cancelLabel={common("action.cancel")}
              tone="danger"
              confirming={remove.isPending}
              returnFocus={() => removeTrigger.current?.focus()}
              onConfirm={doRemove}
            />
          </span>
        ) : null
      }
    />
  );
}

function AddMember({
  workspaceId,
  sectorId,
  candidates,
}: {
  workspaceId: string;
  sectorId: string;
  candidates: { id: string; name: string }[];
}) {
  const t = useMessages("sectors");
  const describe = useErrorMessage("sectors");
  const [userId, setUserId] = useState("");
  const [role, setRole] = useState<SectorMemberRole>("member");
  const add = useApiMutation("setSectorMember", {
    invalidates: () => [{ method: "listSectorMembers", args: { workspaceId, sectorId } }],
  });
  const picked = candidates.some((each) => each.id === userId);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!picked || add.isPending) return;
    add.mutate({ workspaceId, sectorId, userId, body: { role } }, { onSuccess: () => setUserId("") });
  };
  if (candidates.length === 0) return <SheetNote>{t("members.everyone")}</SheetNote>;
  return (
    <form aria-label={t("members.add")} onSubmit={submit}>
      <Group label={t("members.add")}>
        <div className="sector-fields">
          <Field label={t("members.person")}>
            <Select
              value={userId}
              disabled={add.isPending}
              onValueChange={(value) => {
                if (add.isPending) return;
                add.reset();
                setUserId(value);
              }}
              placeholder={t("members.person.pick")}
            >
              {candidates.map((person) => (
                <SelectItem key={person.id} value={person.id}>
                  {person.name}
                </SelectItem>
              ))}
            </Select>
          </Field>
          <Field label={t("members.role")}>
            <Select value={role} disabled={add.isPending} onValueChange={(value) => setRole(asRole(value))}>
              {ROLES.map((each) => (
                <SelectItem key={each} value={each}>
                  {t(`role.${each}`)}
                </SelectItem>
              ))}
            </Select>
          </Field>
          {add.isError && <Callout tone="danger">{describe(add.error)}</Callout>}
        </div>
        <GroupActions>
          <Button type="submit" variant="primary" disabled={!picked} loading={add.isPending}>
            {t("members.add")}
          </Button>
        </GroupActions>
      </Group>
    </form>
  );
}
