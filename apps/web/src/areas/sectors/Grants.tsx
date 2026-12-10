// What the sector may use, a sub-view of its page: connectors, credentials, external data sources, bases,
// mailboxes, runners and their folders, each to read, use or write. Only an admin grants or revokes, a revoke
// after a confirmation; members see the list, and anyone else is told who may. An archived sector takes no new
// grant, but its grants can still be revoked.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { SectorGrant, SectorGrantKind, SectorGrantMode } from "@vanr/contract";
import {
  Button,
  Callout,
  ConfirmDialog,
  Field,
  Group,
  GroupActions,
  Input,
  Row,
  Select,
  SelectItem,
} from "@vanr/ui";
import { type FormEvent, useRef, useState } from "react";
import { useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useRelativeTime } from "../../i18n/relative-time.tsx";
import type { SectorTabProps } from "./access.ts";
import { GRANT_KINDS, GRANT_MODES, isFolderId, type Resources, useResources } from "./resources.ts";
import { isArchived } from "./shared.ts";
import { SheetNote, TabState } from "./TabState.tsx";

export function AccessView({ workspaceId, sector, access }: SectorTabProps) {
  const t = useMessages("sectors");
  const [kind, setKind] = useState<SectorGrantKind>("connection");
  const granting = access.admin && !isArchived(sector);
  // Someone outside the sector is told who sees its grants, without asking the server for them.
  const outside = access.known && !access.member;
  const grants = useApiQuery("listSectorGrants", { workspaceId, sectorId: sector.id }, { enabled: !outside });
  const wanted = new Set<SectorGrantKind>([
    ...(grants.data ?? []).map((grant) => grant.resourceKind),
    ...(granting ? [kind] : []),
  ]);
  const resources = useResources(workspaceId, wanted);
  const label = t("grants.title");
  if (outside) return <SheetNote label={label}>{t("access.forbidden.body")}</SheetNote>;

  return (
    <>
      <TabState
        query={grants}
        label={label}
        failed={t("grants.failed")}
        forbidden={t("access.forbidden.body")}
      >
        {(list) =>
          list.length === 0 ? (
            <SheetNote label={label}>{t("grants.empty")}</SheetNote>
          ) : (
            <Group label={label} list>
              {list.map((grant) => (
                <GrantRow
                  key={grant.id}
                  workspaceId={workspaceId}
                  grant={grant}
                  resources={resources}
                  revocable={access.admin}
                />
              ))}
            </Group>
          )
        }
      </TabState>
      {granting && grants.data !== undefined && (
        <AddGrant
          workspaceId={workspaceId}
          sectorId={sector.id}
          kind={kind}
          onKind={setKind}
          resources={resources}
        />
      )}
    </>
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
    <Row
      title={name}
      detail={
        revoke.isError
          ? describe(revoke.error)
          : t("grants.line", {
              kind: t(`grants.kind.${grant.resourceKind}`),
              mode: t(`grants.mode.${grant.mode}`),
            })
      }
      value={t("grants.granted", { when: when(grant.createdAt) })}
      trailing={
        revocable ? (
          <span className="sector-row-tools">
            <Button
              ref={revokeTrigger}
              size="sm"
              variant="quiet"
              aria-label={t("grants.revokeOf", { name })}
              disabled={revoke.isPending}
              onClick={() => setAsking(true)}
            >
              {t("grants.revoke")}
            </Button>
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
          </span>
        ) : null
      }
    />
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
    <form aria-label={t("grants.add")} onSubmit={submit}>
      <Group label={t("grants.add")}>
        <div className="sector-fields">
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
          {add.isError && <Callout tone="danger">{describe(add.error)}</Callout>}
        </div>
        <GroupActions>
          <Button type="submit" variant="primary" disabled={!ready} loading={add.isPending}>
            {t("grants.add")}
          </Button>
        </GroupActions>
      </Group>
    </form>
  );
}
