// The sector's people: each with their role, a lead runs the sector and a member works in it. Its lead
// or an admin adds people from the workspace, changes a role or takes someone out, after a confirmation.
// Each row keeps its own change and its own error. An archived sector takes no new person and no role
// change; taking someone out still works there, as on the server.
import type { UseQueryResult } from "@tanstack/react-query";
import type { ApiError } from "@vanr/client";
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { SectorMember, SectorMemberRole } from "@vanr/contract";
import { Button, Callout, ConfirmDialog, EmptyState, Field, Select, SelectItem } from "@vanr/ui";
import { type FormEvent, useRef, useState } from "react";
import { useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import type { SectorTabProps } from "./access.ts";
import { isArchived } from "./shared.ts";
import { TabState } from "./TabState.tsx";

const ROLES: readonly SectorMemberRole[] = ["lead", "member"];
const asRole = (value: string): SectorMemberRole => ROLES.find((each) => each === value) ?? "member";

type Props = SectorTabProps & { members: UseQueryResult<SectorMember[], ApiError> };

export function Members({ workspaceId, sector, access, members }: Props) {
  const t = useMessages("sectors");
  const people = useApiQuery("listMembers", { workspaceId });
  const nameOf = (userId: string) => people.data?.find((person) => person.userId === userId)?.name ?? userId;
  const archived = isArchived(sector);

  return (
    <div className="sector-access">
      <h3 className="sector-tab__title">{t("members.title")}</h3>
      <p className="sector-tab__intro">{t("members.intro")}</p>
      <TabState query={members} failed={t("members.failed")}>
        {(list) =>
          list.length === 0 ? (
            <EmptyState title={t("members.empty.title")} description={t("members.empty.body")} />
          ) : (
            <ul className="sector-rows" aria-label={t("members.title")}>
              {[...list]
                .sort(
                  (a, b) => a.role.localeCompare(b.role) || nameOf(a.userId).localeCompare(nameOf(b.userId)),
                )
                .map((member) => (
                  <li key={member.userId}>
                    <MemberRow
                      workspaceId={workspaceId}
                      sectorId={sector.id}
                      member={member}
                      name={nameOf(member.userId)}
                      self={member.userId === access.me}
                      manage={access.manage}
                      archived={archived}
                    />
                  </li>
                ))}
            </ul>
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
    </div>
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
    <article className="sector-row" aria-label={name}>
      <div className="sector-row__main">
        <span className="sector-row__title">{name}</span>
        {error !== null && <Callout tone="danger">{describe(error)}</Callout>}
      </div>
      <div className="sector-row__side">
        {manage && !archived ? (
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
        ) : (
          <span className="sector-row__detail">{t(`role.${member.role}`)}</span>
        )}
        {manage && (
          <Button
            ref={removeTrigger}
            size="sm"
            variant="ghost"
            aria-label={t("members.removeOf", { name })}
            disabled={busy}
            onClick={() => setAsking(true)}
          >
            {t("members.remove")}
          </Button>
        )}
      </div>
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
    </article>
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
  if (candidates.length === 0) return <p className="sector-tab__note">{t("members.everyone")}</p>;
  return (
    <form className="sector-inline-form" aria-label={t("members.add")} onSubmit={submit}>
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
      <Button type="submit" variant="primary" disabled={!picked} loading={add.isPending}>
        {t("members.add")}
      </Button>
      {add.isError && <Callout tone="danger">{describe(add.error)}</Callout>}
    </form>
  );
}
