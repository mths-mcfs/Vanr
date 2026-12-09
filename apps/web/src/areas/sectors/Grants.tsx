// What the sector may use: connectors, credentials, external data sources, bases, mailboxes, runners and their
// folders, each to read, use or write. An agent grant left from before still lists and can be revoked. Only an
// admin grants or revokes, a revoke after a confirmation; members see the list. An archived sector takes no new
// grant, but its grants can still be revoked.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { SectorGrant, SectorGrantKind, SectorGrantMode } from "@vanr/contract";
import { Button, Callout, ConfirmDialog, EmptyState, Field, Input, Select, SelectItem } from "@vanr/ui";
import { type FormEvent, useRef, useState } from "react";
import { useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useRelativeTime } from "../../i18n/relative-time.tsx";
import type { SectorTabProps } from "./access.ts";
import { GRANT_KINDS, GRANT_MODES, isFolderId, type Resources, useResources } from "./resources.ts";
import { isArchived } from "./shared.ts";
import { TabState } from "./TabState.tsx";

export function Grants({ workspaceId, sector, access }: SectorTabProps) {
  const t = useMessages("sectors");
  const [kind, setKind] = useState<SectorGrantKind>("connection");
  const granting = access.admin && !isArchived(sector);
  const grants = useApiQuery("listSectorGrants", { workspaceId, sectorId: sector.id });
  const wanted = new Set<SectorGrantKind>([
    ...(grants.data ?? []).map((grant) => grant.resourceKind),
    ...(granting ? [kind] : []),
  ]);
  const resources = useResources(workspaceId, wanted);

  return (
    <div className="sector-access">
      <h3 className="sector-tab__title">{t("grants.title")}</h3>
      <p className="sector-tab__intro">{t("grants.intro")}</p>
      <TabState query={grants} failed={t("grants.failed")}>
        {(list) =>
          list.length === 0 ? (
            <EmptyState title={t("grants.empty.title")} description={t("grants.empty.body")} />
          ) : (
            <ul className="sector-rows" aria-label={t("grants.title")}>
              {list.map((grant) => (
                <li key={grant.id}>
                  <GrantRow
                    workspaceId={workspaceId}
                    grant={grant}
                    resources={resources}
                    revocable={access.admin}
                  />
                </li>
              ))}
            </ul>
          )
        }
      </TabState>
      {granting && (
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
  workspaceId,
  grant,
  resources,
  revocable,
}: {
  workspaceId: string;
  grant: SectorGrant;
  resources: Resources;
  revocable: boolean;
}) {
  const t = useMessages("sectors");
  const common = useMessages("common");
  const describe = useErrorMessage("sectors");
  const when = useRelativeTime();
  const [asking, setAsking] = useState(false);
  const revokeTrigger = useRef<HTMLButtonElement>(null);
  const revoke = useApiMutation("revokeSectorGrant", {
    invalidates: () => [{ method: "listSectorGrants", args: { workspaceId, sectorId: grant.sectorId } }],
  });
  const name = resources.name(grant.resourceKind, grant.resourceId);
  const doRevoke = () => {
    if (revoke.isPending) return;
    revoke.mutate(
      { workspaceId, sectorId: grant.sectorId, grantId: grant.id },
      { onSettled: () => setAsking(false) },
    );
  };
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
        {revoke.isError && <Callout tone="danger">{describe(revoke.error)}</Callout>}
      </div>
      {revocable && (
        <div className="sector-row__side">
          <Button
            ref={revokeTrigger}
            size="sm"
            variant="ghost"
            aria-label={t("grants.revokeOf", { name })}
            disabled={revoke.isPending}
            onClick={() => setAsking(true)}
          >
            {t("grants.revoke")}
          </Button>
        </div>
      )}
      <ConfirmDialog
        open={asking}
        onOpenChange={(open) => !open && setAsking(false)}
        title={t("grants.revoke.title", { name })}
        description={t("grants.revoke.body")}
        confirmLabel={t("grants.revoke")}
        cancelLabel={common("action.cancel")}
        tone="danger"
        confirming={revoke.isPending}
        returnFocus={() => revokeTrigger.current?.focus()}
        onConfirm={doRevoke}
      />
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
  const typed = resourceId.trim();
  const shaped = kind !== "runner_folder" || options !== null || isFolderId(typed);
  const ready = typed !== "" && shaped && !add.isPending;
  const hint =
    options !== null && options.length === 0
      ? t("grants.resource.none")
      : kind === "runner_folder"
        ? t("grants.resource.folder")
        : options === null
          ? t("grants.resource.byId")
          : undefined;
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
          disabled={add.isPending}
          onValueChange={(value) => {
            if (add.isPending) return;
            onKind(GRANT_KINDS.find((each) => each === value) ?? "connection");
            setResourceId("");
            add.reset();
          }}
        >
          {GRANT_KINDS.map((each) => (
            <SelectItem key={each} value={each}>
              {t(`grants.kind.${each}`)}
            </SelectItem>
          ))}
        </Select>
      </Field>
      <Field label={t("grants.resource")} {...(hint !== undefined && { hint })}>
        {options === null ? (
          <Input
            value={resourceId}
            disabled={add.isPending}
            onChange={(event) => setResourceId(event.target.value)}
          />
        ) : (
          <Select
            value={resourceId}
            disabled={add.isPending}
            onValueChange={setResourceId}
            placeholder={t("grants.resource.pick")}
          >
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
          disabled={add.isPending}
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
