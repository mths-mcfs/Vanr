// The Access section of the settings: what the workspace's Principal Agent may reach, then what each
// sector was granted. The agent's group switches "everything" (all there is, present and future) and sets
// how far it reaches into each workspace connection (nothing, reading, or reading and changing); turning
// "everything" off spells out what it gave, so nothing changes until the person narrows a connection.
// Its channel rules, mailboxes and databases live in its own settings section. A sector's group lists
// each resource granted to it and the mode of the grant; the sector's own page changes them. Only someone
// who manages agents opens this section.
import { useApiQuery } from "@vanr/client/react";
import type { Agent, AgentAccess, Sector, SectorGrant, SectorGrantKind } from "@vanr/contract";
import {
  AgentSigil,
  Button,
  EmptyState,
  Group,
  GroupLabel,
  IdentityRow,
  Row,
  Select,
  SelectItem,
  Switch,
  Tile,
} from "@vanr/ui";
import { Blocks } from "lucide-react";
import { type ReactNode, useMemo } from "react";
import { AppLink, useRouteParams } from "../../../app/navigation.tsx";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { isForbidden } from "../../sectors/access.ts";
import { useResources } from "../../sectors/resources.ts";
import { toneOf } from "../../sectors/shared.ts";
import { useAccessChange } from "./access-change.ts";
import { CONN_LEVELS } from "./levels.ts";
import { PartError, PartLoading, useForgetReadOnLoss } from "./shared.tsx";

const READS = ["listAgents", "getAgentAccess"] as const;

export function AccessSection() {
  const t = useMessages("control");
  const { workspaceId } = useRouteParams("settings");
  const agents = useApiQuery("listAgents", { workspaceId });
  // The workspace has one Principal Agent; the server's list may still hold others from before.
  const principal = agents.data?.find((agent) => agent.isPrimary === true && agent.archivedAt === null);
  const access = useApiQuery(
    "getAgentAccess",
    { workspaceId, agentId: principal?.id ?? "" },
    { enabled: principal !== undefined },
  );
  useForgetReadOnLoss(workspaceId, READS, agents.error ?? access.error);

  let agent: ReactNode;
  if (agents.isPending) agent = <PartLoading />;
  else if (agents.isError)
    agent = <PartError title={t("grid.failed")} error={agents.error} onRetry={() => void agents.refetch()} />;
  else if (principal === undefined)
    agent = <EmptyState title={t("grid.noAgent")} description={t("grid.noAgentBody")} />;
  else if (access.isError)
    agent = <PartError title={t("grid.failed")} error={access.error} onRetry={() => void access.refetch()} />;
  else if (access.data === undefined) agent = <PartLoading />;
  else
    agent = (
      <AgentAccessGroup
        key={`${workspaceId}/${principal.id}`}
        workspaceId={workspaceId}
        agent={principal}
        current={access.data}
      />
    );
  return (
    <>
      {agent}
      <SectorsAccess workspaceId={workspaceId} />
    </>
  );
}

function AgentAccessGroup({
  workspaceId,
  agent,
  current,
}: {
  workspaceId: string;
  agent: Agent;
  current: AgentAccess;
}) {
  const t = useMessages("control");
  const change = useAccessChange(workspaceId, agent.id);
  return (
    <Group
      role="group"
      aria-label={agent.name}
      aria-busy={change.pending}
      data-everything={current.all}
      onFocusCapture={change.onFocusCapture}
    >
      <IdentityRow
        tile={
          <Tile>
            <AgentSigil agentId={agent.id} appearance={agent.appearance} name="" aria-hidden="true" />
          </Tile>
        }
        name={agent.name}
        description={t("grid.agentLead")}
        trailing={
          <Switch
            label={t("grid.everything")}
            labelPosition="start"
            checked={current.all}
            disabled={change.pending}
            onCheckedChange={(on) => change.setEverything(on)}
          />
        }
      />
      {current.connectors.map((connection) => (
        <Row
          key={connection.connectionId}
          kind="property"
          className="access-row"
          title={connection.label}
          trailing={
            <Select
              size="sm"
              className="access-row__level"
              value={connection.state}
              disabled={current.all || change.pending}
              aria-label={t("grid.levelFor", { agent: agent.name, connection: connection.label })}
              onValueChange={(next) => {
                const level = CONN_LEVELS.find((each) => each === next);
                if (level !== undefined && level !== connection.state) change.setLevel(connection, level);
              }}
            >
              {CONN_LEVELS.map((level) => (
                <SelectItem key={level} value={level}>
                  {t(`grid.level.${level}`)}
                </SelectItem>
              ))}
              {connection.state === "custom" && (
                <SelectItem value="custom" disabled>
                  {t("grid.level.custom")}
                </SelectItem>
              )}
            </Select>
          }
        />
      ))}
      {current.connectors.length === 0 && (
        <Row
          kind="property"
          title={t("grid.noConnections")}
          value={t("grid.connect")}
          link={<AppLink route="settings" params={{ workspaceId, section: "connectors" }} />}
        />
      )}
      <Row
        kind="property"
        title={t("grid.more")}
        link={<AppLink route="settings" params={{ workspaceId, section: "agent" }} />}
      />
    </Group>
  );
}

function SectorsAccess({ workspaceId }: { workspaceId: string }) {
  const t = useMessages("control");
  const sectors = useApiQuery("listSectors", { workspaceId });
  const live = (sectors.data ?? [])
    .filter((sector) => sector.archivedAt === null)
    .sort((a, b) => a.name.localeCompare(b.name));
  return (
    <>
      <GroupLabel>{t("grid.sectors")}</GroupLabel>
      {sectors.isPending ? (
        <PartLoading />
      ) : sectors.isError ? (
        <PartError
          title={t("grid.sectorsFailed")}
          error={sectors.error}
          onRetry={() => void sectors.refetch()}
        />
      ) : live.length === 0 ? (
        <p className="access-note">{t("grid.noSectors")}</p>
      ) : (
        live.map((sector) => (
          <SectorAccessGroup key={`${workspaceId}/${sector.id}`} workspaceId={workspaceId} sector={sector} />
        ))
      )}
    </>
  );
}

const NO_KINDS: ReadonlySet<SectorGrantKind> = new Set();

function SectorAccessGroup({ workspaceId, sector }: { workspaceId: string; sector: Sector }) {
  const t = useMessages("control");
  const common = useMessages("common");
  const describe = useErrorMessage("control");
  const grants = useApiQuery("listSectorGrants", { workspaceId, sectorId: sector.id });
  const live = (grants.data ?? []).filter((grant) => grant.revokedAt === null);
  const kinds = useMemo(
    () => (grants.data === undefined ? NO_KINDS : new Set(grants.data.map((grant) => grant.resourceKind))),
    [grants.data],
  );
  const resources = useResources(workspaceId, kinds);
  const paused = sector.status === "paused";
  return (
    <Group role="group" aria-label={sector.name}>
      <IdentityRow
        tile={<Tile tone={toneOf(sector.id)} icon={Blocks} />}
        name={sector.name}
        description={sector.description === "" ? undefined : sector.description}
        value={
          paused
            ? t("grid.sectorPaused")
            : grants.data !== undefined && live.length === 0
              ? t("grid.sectorNothing")
              : undefined
        }
        link={<AppLink route="sector" params={{ workspaceId, sectorId: sector.id }} />}
      />
      {grants.isPending ? (
        <Row kind="property" title={<span className="access-muted">{common("state.loading")}</span>} />
      ) : grants.isError ? (
        isForbidden(grants.error) ? (
          <Row kind="property" title={<span className="access-muted">{t("grid.grantsHidden")}</span>} />
        ) : (
          <Row
            kind="property"
            title={t("grid.grantsFailed", { sector: sector.name })}
            detail={describe(grants.error)}
            trailing={
              <Button size="sm" variant="quiet" onClick={() => void grants.refetch()}>
                {common("action.retry")}
              </Button>
            }
          />
        )
      ) : (
        live.map((grant: SectorGrant) => (
          <Row
            key={grant.id}
            kind="property"
            title={resources.name(grant.resourceKind, grant.resourceId)}
            detail={t(`grid.kind.${grant.resourceKind}`)}
            value={t(`grid.mode.${grant.mode}`)}
          />
        ))
      )}
    </Group>
  );
}
