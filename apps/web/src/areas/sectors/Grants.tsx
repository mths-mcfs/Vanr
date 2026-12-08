// What the sector may use: agents, connectors, credentials, bases, mailboxes, runners and their folders,
// each to read, use or write. Only an admin grants or revokes; members see the list.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { SectorGrant, SectorGrantKind, SectorGrantMode } from "@vanr/contract";
import { Button, Callout, EmptyState, Field, Input, Select, SelectItem } from "@vanr/ui";
import { type FormEvent, useState } from "react";
import { useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useRelativeTime } from "../../i18n/relative-time.tsx";
import type { SectorTabProps } from "./access.ts";
import { GRANT_KINDS, GRANT_MODES, type Resources, useResources } from "./resources.ts";
import { TabState } from "./TabState.tsx";

export function Grants({ workspaceId, sector, access }: SectorTabProps) {
  const t = useMessages("sectors");
  const describe = useErrorMessage("sectors");
  const [kind, setKind] = useState<SectorGrantKind>("agent");
  const grants = useApiQuery("listSectorGrants", { workspaceId, sectorId: sector.id });
  const wanted = new Set<SectorGrantKind>([
    ...(grants.data ?? []).map((grant) => grant.resourceKind),
    ...(access.admin ? [kind] : []),
  ]);
  const resources = useResources(workspaceId, wanted);
  const revoke = useApiMutation("revokeSectorGrant", {
    invalidates: () => [{ method: "listSectorGrants", args: { workspaceId, sectorId: sector.id } }],
  });

  return (
    <div className="sector-access">
      <h3 className="sector-tab__title">{t("grants.title")}</h3>
      <p className="sector-tab__intro">{t("grants.intro")}</p>
      {revoke.isError && <Callout tone="danger">{describe(revoke.error)}</Callout>}
      <TabState query={grants} failed={t("grants.failed")}>
        {(list) =>
          list.length === 0 ? (
            <EmptyState title={t("grants.empty.title")} description={t("grants.empty.body")} />
          ) : (
            <ul className="sector-rows" aria-label={t("grants.title")}>
              {list.map((grant) => (
                <li key={grant.id}>
                  <GrantRow
                    grant={grant}
                    resources={resources}
                    onRevoke={
                      access.admin
                        ? () => revoke.mutate({ workspaceId, sectorId: sector.id, grantId: grant.id })
                        : undefined
                    }
                  />
                </li>
              ))}
            </ul>
          )
        }
      </TabState>
      {access.admin && (
        <AddGrant
          workspaceId={workspaceId}
          sectorId={sector.id}
          kind={kind}
          onKind={setKind}
          resources={resources}
        />
      )}
    </div>
  );
}

function GrantRow({
  grant,
  resources,
  onRevoke,
}: {
  grant: SectorGrant;
  resources: Resources;
  onRevoke: (() => void) | undefined;
}) {
  const t = useMessages("sectors");
  const when = useRelativeTime();
  const name = resources.name(grant.resourceKind, grant.resourceId);
  return (
    <article className="sector-row" aria-label={name}>
      <div className="sector-row__main">
        <span className="sector-row__title">{name}</span>
        <p className="sector-row__detail">
          {t("grants.line", {
            kind: t(`grants.kind.${grant.resourceKind}`),
            mode: t(`grants.mode.${grant.mode}`),
            when: when(grant.createdAt),
          })}
        </p>
      </div>
      {onRevoke !== undefined && (
        <div className="sector-row__side">
          <Button size="sm" variant="ghost" aria-label={t("grants.revokeOf", { name })} onClick={onRevoke}>
            {t("grants.revoke")}
          </Button>
        </div>
      )}
    </article>
  );
}

function AddGrant({
  workspaceId,
  sectorId,
  kind,
  onKind,
  resources,
}: {
  workspaceId: string;
  sectorId: string;
  kind: SectorGrantKind;
  onKind: (kind: SectorGrantKind) => void;
  resources: Resources;
}) {
  const t = useMessages("sectors");
  const describe = useErrorMessage("sectors");
  const [resourceId, setResourceId] = useState("");
  const [mode, setMode] = useState<SectorGrantMode>("use");
  const add = useApiMutation("createSectorGrant", {
    invalidates: () => [{ method: "listSectorGrants", args: { workspaceId, sectorId } }],
  });
  const options = resources.options(kind);
  const ready = resourceId.trim() !== "" && !add.isPending;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    add.mutate(
      { workspaceId, sectorId, body: { resourceKind: kind, resourceId: resourceId.trim(), mode } },
      { onSuccess: () => setResourceId("") },
    );
  };
  return (
    <form className="sector-inline-form" aria-label={t("grants.add")} onSubmit={submit}>
      <Field label={t("grants.kind")}>
        <Select
          value={kind}
          onValueChange={(value) => {
            onKind(GRANT_KINDS.find((each) => each === value) ?? "agent");
            setResourceId("");
          }}
        >
          {GRANT_KINDS.map((each) => (
            <SelectItem key={each} value={each}>
              {t(`grants.kind.${each}`)}
            </SelectItem>
          ))}
        </Select>
      </Field>
      <Field label={t("grants.resource")} {...(options === null && { hint: t("grants.resource.byId") })}>
        {options === null ? (
          <Input value={resourceId} onChange={(event) => setResourceId(event.target.value)} />
        ) : (
          <Select value={resourceId} onValueChange={setResourceId} placeholder={t("grants.resource.pick")}>
            {options.map((each) => (
              <SelectItem key={each.id} value={each.id}>
                {each.name}
              </SelectItem>
            ))}
          </Select>
        )}
      </Field>
      <Field label={t("grants.mode")}>
        <Select
          value={mode}
          onValueChange={(value) => setMode(GRANT_MODES.find((each) => each === value) ?? "use")}
        >
          {GRANT_MODES.map((each) => (
            <SelectItem key={each} value={each}>
              {t(`grants.mode.${each}`)}
            </SelectItem>
          ))}
        </Select>
      </Field>
      <Button type="submit" variant="primary" disabled={!ready} loading={add.isPending}>
        {t("grants.add")}
      </Button>
      {add.isError && <Callout tone="danger">{describe(add.error)}</Callout>}
    </form>
  );
}
