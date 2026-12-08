// The sector's people: each with their role, a lead runs the sector and a member works in it. Its lead
// or an admin adds people from the workspace, changes a role or takes someone out.
import type { UseQueryResult } from "@tanstack/react-query";
import type { ApiError } from "@vanr/client";
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { SectorMember, SectorMemberRole } from "@vanr/contract";
import { Button, Callout, EmptyState, Field, Select, SelectItem } from "@vanr/ui";
import { type FormEvent, useState } from "react";
import { useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import type { SectorTabProps } from "./access.ts";
import { TabState } from "./TabState.tsx";

const ROLES: readonly SectorMemberRole[] = ["lead", "member"];
const asRole = (value: string): SectorMemberRole => ROLES.find((each) => each === value) ?? "member";

type Props = SectorTabProps & { members: UseQueryResult<SectorMember[], ApiError> };

export function Members({ workspaceId, sector, access, members }: Props) {
  const t = useMessages("sectors");
  const describe = useErrorMessage("sectors");
  const people = useApiQuery("listMembers", { workspaceId });
  const nameOf = (userId: string) => people.data?.find((person) => person.userId === userId)?.name ?? userId;
  const changed = () => [
    { method: "listSectorMembers" as const, args: { workspaceId, sectorId: sector.id } },
  ];
  const set = useApiMutation("setSectorMember", { invalidates: changed });
  const remove = useApiMutation("deleteSectorMember", { invalidates: changed });
  const error = set.error ?? remove.error;

  return (
    <div className="sector-access">
      <h3 className="sector-tab__title">{t("members.title")}</h3>
      <p className="sector-tab__intro">{t("members.intro")}</p>
      {error !== null && <Callout tone="danger">{describe(error)}</Callout>}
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
                .map((member) => {
                  const name = nameOf(member.userId);
                  return (
                    <li key={member.userId}>
                      <article className="sector-row" aria-label={name}>
                        <div className="sector-row__main">
                          <span className="sector-row__title">{name}</span>
                        </div>
                        <div className="sector-row__side">
                          {access.manage ? (
                            <>
                              <Select
                                size="sm"
                                aria-label={t("members.roleOf", { name })}
                                value={member.role}
                                onValueChange={(value) =>
                                  set.mutate({
                                    workspaceId,
                                    sectorId: sector.id,
                                    userId: member.userId,
                                    body: { role: asRole(value) },
                                  })
                                }
                              >
                                {ROLES.map((role) => (
                                  <SelectItem key={role} value={role}>
                                    {t(`role.${role}`)}
                                  </SelectItem>
                                ))}
                              </Select>
                              <Button
                                size="sm"
                                variant="ghost"
                                aria-label={t("members.removeOf", { name })}
                                onClick={() =>
                                  remove.mutate({ workspaceId, sectorId: sector.id, userId: member.userId })
                                }
                              >
                                {t("members.remove")}
                              </Button>
                            </>
                          ) : (
                            <span className="sector-row__detail">{t(`role.${member.role}`)}</span>
                          )}
                        </div>
                      </article>
                    </li>
                  );
                })}
            </ul>
          )
        }
      </TabState>
      {access.manage && members.data !== undefined && (
        <AddMember
          workspaceId={workspaceId}
          sectorId={sector.id}
          candidates={(people.data ?? [])
            .filter((person) => !members.data.some((member) => member.userId === person.userId))
            .map((person) => ({ id: person.userId, name: person.name }))
            .sort((a, b) => a.name.localeCompare(b.name))}
        />
      )}
    </div>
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
        <Select value={userId} onValueChange={setUserId} placeholder={t("members.person.pick")}>
          {candidates.map((person) => (
            <SelectItem key={person.id} value={person.id}>
              {person.name}
            </SelectItem>
          ))}
        </Select>
      </Field>
      <Field label={t("members.role")}>
        <Select value={role} onValueChange={(value) => setRole(asRole(value))}>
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
