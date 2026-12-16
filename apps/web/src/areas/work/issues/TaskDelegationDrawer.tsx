// Optional Delegation & AI drawer on a task: closed by default so human task views stay free of
// technical AI noise (USD cap, tool/session logs, AI verification criteria, triage). Expanding
// reveals sector delegation (`delegatedSectorId`) and agent/AI controls respecting D4 (no AI
// agent delegation on private projects).
import { useApiQuery } from "@vanr/client/react";
import type { Issue, IssueColumn, IssuePatch } from "@vanr/contract";
import { Button, Callout, Chip, Group, Row, Select, SelectItem } from "@vanr/ui";
import { ChevronDown, ChevronUp, Sparkles } from "lucide-react";
import { useId, useMemo, useState } from "react";
import { useMessages } from "../../../i18n/react.tsx";
import { isArchived } from "../../sectors/shared.ts";
import { PartError, PartLoading } from "../parts.tsx";
import { Triage, useSuggestTriage } from "./Ai.tsx";
import { Criteria } from "./Criteria.tsx";
import { AgentPart } from "./Delegation.tsx";
import { sessionOpen } from "./rules.ts";
import { type Actors, Part } from "./shared.tsx";

const NO_SECTOR = "__none";

export type DelegationAiAccess = "allowed" | "private" | "loading" | "error";

export function TaskDelegationDrawer({
  workspaceId,
  issue,
  aiAccess,
  permissionsError,
  onRetryPermissions,
  columns,
  actors,
  busy,
  canEdit,
  onPatch,
}: {
  workspaceId: string;
  issue: Issue;
  aiAccess: DelegationAiAccess;
  permissionsError: unknown;
  onRetryPermissions: () => void;
  columns: IssueColumn[];
  actors: Actors;
  busy: boolean;
  canEdit: boolean;
  onPatch: (body: IssuePatch) => void;
}) {
  const t = useMessages("work");
  const panelId = useId();
  const [open, setOpen] = useState(false);

  const delegatedSectorId = issue.delegatedSectorId ?? null;

  // Fetch sectors when the drawer is open or when a delegated sector chip needs its name.
  const sectorsQuery = useApiQuery(
    "listSectors",
    { workspaceId, query: { archived: "1" } },
    { enabled: open || delegatedSectorId !== null },
  );

  const sectorOptions = useMemo(() => {
    const all = sectorsQuery.data ?? [];
    const active = all.filter((sector) => !isArchived(sector));
    const current =
      delegatedSectorId === null
        ? undefined
        : all.find((sector) => sector.id === delegatedSectorId && isArchived(sector));
    return [...(current !== undefined ? [current] : []), ...active].sort((a, b) =>
      a.name.localeCompare(b.name),
    );
  }, [delegatedSectorId, sectorsQuery.data]);

  const delegatedSector =
    delegatedSectorId === null
      ? null
      : (sectorsQuery.data?.find((sector) => sector.id === delegatedSectorId) ?? null);

  const triage = useSuggestTriage(workspaceId, issue);
  const activeSession = issue.session !== null && sessionOpen(issue.session.state);

  return (
    <div className="work-delegation-section">
      <div className="work-delegation-bar">
        <Button
          type="button"
          variant="quiet"
          size="sm"
          icon={<Sparkles size={14} />}
          aria-expanded={open}
          aria-controls={panelId}
          onClick={() => setOpen((current) => !current)}
        >
          <span>{t("delegationDrawer.title")}</span>
          {open ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
        </Button>

        <div className="work-delegation-bar__chips">
          {delegatedSector !== null && (
            <Chip>{t("delegationDrawer.sectorChip", { name: delegatedSector.name })}</Chip>
          )}
          {issue.delegate !== null && (
            <Chip>
              {activeSession && issue.session !== null
                ? `${actors.name(issue.delegate)} · ${t(`session.state.${issue.session.state}`)}`
                : actors.name(issue.delegate)}
            </Chip>
          )}
          {aiAccess === "allowed" && issue.triage?.state === "pending" && <Chip>{t("triage.chip")}</Chip>}
        </div>
      </div>

      {open && (
        <section id={panelId} className="work-delegation-drawer" aria-label={t("delegationDrawer.title")}>
          <Part label={t("delegationDrawer.sectorTitle")}>
            <Group>
              <Row
                kind="property"
                className="work-issue__edit"
                title={t("delegationDrawer.sectorLabel")}
                value={
                  <Select
                    size="sm"
                    aria-label={t("delegationDrawer.sectorLabel")}
                    value={delegatedSectorId ?? NO_SECTOR}
                    disabled={busy || !canEdit}
                    onValueChange={(value) =>
                      onPatch({ delegatedSectorId: value === NO_SECTOR ? null : value })
                    }
                  >
                    <SelectItem value={NO_SECTOR}>{t("delegationDrawer.noSector")}</SelectItem>
                    {sectorOptions.map((sector) => (
                      <SelectItem key={sector.id} value={sector.id}>
                        {sector.name}
                      </SelectItem>
                    ))}
                  </Select>
                }
              />
            </Group>
          </Part>

          {aiAccess === "private" ? (
            <Callout tone="info" role="status">
              {t("delegationDrawer.privateNotice")}
            </Callout>
          ) : aiAccess === "loading" ? (
            <PartLoading />
          ) : aiAccess === "error" ? (
            <PartError
              title={t("issue.permissionsFailed")}
              error={permissionsError}
              onRetry={onRetryPermissions}
            />
          ) : (
            <>
              {issue.triage?.state === "pending" ? (
                <Triage
                  key={issue.triage.at}
                  issue={issue}
                  actors={actors}
                  columns={columns}
                  busy={busy || !canEdit}
                  onPatch={onPatch}
                />
              ) : (
                triage !== null &&
                canEdit && (
                  <div className="work-delegation-drawer__triage">
                    <Button
                      variant="quiet"
                      size="sm"
                      icon={<Sparkles size={14} />}
                      disabled={triage.pending || busy}
                      loading={triage.pending}
                      onClick={triage.run}
                    >
                      {t("triage.suggest")}
                    </Button>
                  </div>
                )
              )}

              <AgentPart
                workspaceId={workspaceId}
                issue={issue}
                actors={actors}
                busy={busy || !canEdit}
                onPatch={onPatch}
              />
              <Criteria workspaceId={workspaceId} issue={issue} actors={actors} />
            </>
          )}
        </section>
      )}
    </div>
  );
}
