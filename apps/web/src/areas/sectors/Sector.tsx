// One sector's page. The main view is a column of groups: the sector itself (its kill switch, this month's
// budget, its people, its exception chat), its processes, its knowledge, then the rows that open what it may
// use and its settings. Budget, people, access, settings and chat open as sub-views, each at its own address
// (`?view=`), so the browser's back returns to the sector. Decisions live in the Decisions place: a process
// that waits on a person links there.
import { useApiQuery } from "@vanr/client/react";
import type { Sector } from "@vanr/contract";
import { Group, IdentityRow, Screen } from "@vanr/ui";
import { z } from "zod";
import { useRouteParams, useSearch } from "../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { type SectorAccess, type SectorTabProps, useSectorAccess } from "./access.ts";
import { ChatView } from "./ChatTab.tsx";
import { AccessView } from "./Grants.tsx";
import { KnowledgeGroup } from "./KnowledgeTab.tsx";
import { PeopleView } from "./Members.tsx";
import { BudgetView, SectorIdentity } from "./Overview.tsx";
import { ProcessesGroup } from "./ProcessesTab.tsx";
import { SettingsView, SetupGroup } from "./Settings.tsx";
import { isArchived } from "./shared.ts";
import { SECTOR_VIEWS, SectorLink, type SectorSubView, SectorTile } from "./TabState.tsx";

const Address = z.object({ view: z.enum(SECTOR_VIEWS).optional() });
const MAIN: z.infer<typeof Address> = {};

export function SectorScreen() {
  const { workspaceId, sectorId } = useRouteParams("sector");
  return <SectorView key={`${workspaceId}/${sectorId}`} workspaceId={workspaceId} sectorId={sectorId} />;
}

function SectorView({ workspaceId, sectorId }: { workspaceId: string; sectorId: string }) {
  const t = useMessages("sectors");
  const shell = useMessages("shell");
  const { view } = useSearch(Address, MAIN);
  const query = useApiQuery("getSector", { workspaceId, sectorId });
  const access = useSectorAccess(workspaceId, sectorId);
  useDocumentTitle(query.data?.name ?? shell("route.sector"));

  if (query.isPending) return <ScreenLoading />;
  if (query.isError && query.data === undefined) {
    // Without the sector there is no identity row to carry the page's heading.
    return (
      <>
        <h1 className="vr-visually-hidden">{shell("route.sector")}</h1>
        <ScreenError
          title={t("sector.failed")}
          error={query.error}
          namespace="sectors"
          onRetry={() => void query.refetch()}
        />
      </>
    );
  }
  const props: SectorTabProps = { workspaceId, sector: query.data, access };
  const shown = view !== undefined && opens(view, query.data, access) ? view : undefined;

  return (
    <Screen className="sector">
      {shown === undefined ? (
        <>
          <SectorIdentity {...props} />
          <ProcessesGroup {...props} />
          <KnowledgeGroup {...props} />
          <SetupGroup {...props} />
        </>
      ) : (
        <>
          <Group>
            <SectorHeader {...props} />
          </Group>
          {shown === "budget" && <BudgetView {...props} />}
          {shown === "people" && <PeopleView {...props} />}
          {shown === "access" && <AccessView {...props} />}
          {shown === "settings" && <SettingsView {...props} />}
          {shown === "chat" && <ChatView {...props} />}
        </>
      )}
    </Screen>
  );
}

/** Whether the person may open a sub-view; an address they may not open shows the sector instead. */
function opens(view: SectorSubView, sector: Sector, access: SectorAccess): boolean {
  switch (view) {
    case "budget":
      return access.seesSpend;
    case "settings":
      return access.manage && !isArchived(sector);
    default:
      return true;
  }
}

/** A sub-view's first row: the sector, a link back to its page. */
function SectorHeader({ workspaceId, sector }: SectorTabProps) {
  return (
    <IdentityRow
      tile={<SectorTile id={sector.id} />}
      name={sector.name}
      nameAs="h1"
      {...(sector.description !== "" && { description: sector.description })}
      link={<SectorLink workspaceId={workspaceId} sectorId={sector.id} />}
      trailing={null}
    />
  );
}
