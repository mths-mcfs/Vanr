// One sector's workspace: its badge and state on top, then six tabs. The overview holds the kill switch,
// the month's budget, how much its knowledge settled alone and its settings; the others list what lives
// in the sector (processes, local knowledge, decisions, exception channels) and who may use what.
import { useApiQuery } from "@vanr/client/react";
import { Banner, SectorBadge, Tabs, TabsContent, TabsList, TabsTrigger } from "@vanr/ui";
import { ArrowLeft } from "lucide-react";
import { useState } from "react";
import { AppLink, useRouteParams } from "../../app/navigation.tsx";
import { ScreenLoading, useDocumentTitle } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { AccessTab } from "./AccessTab.tsx";
import { useSectorAccess } from "./access.ts";
import { ChatTab } from "./ChatTab.tsx";
import { DecisionsTab } from "./DecisionsTab.tsx";
import { KnowledgeTab } from "./KnowledgeTab.tsx";
import { Overview } from "./Overview.tsx";
import { ProcessesTab } from "./ProcessesTab.tsx";
import { PageError, SectorState } from "./Sectors.tsx";
import { isArchived, isPaused, toneOf } from "./shared.ts";

const TABS = ["overview", "processes", "knowledge", "decisions", "chat", "access"] as const;
type Tab = (typeof TABS)[number];

export function SectorScreen() {
  const { workspaceId, sectorId } = useRouteParams("sector");
  return <SectorView key={`${workspaceId}/${sectorId}`} workspaceId={workspaceId} sectorId={sectorId} />;
}

function SectorView({ workspaceId, sectorId }: { workspaceId: string; sectorId: string }) {
  const t = useMessages("sectors");
  const shell = useMessages("shell");
  const [tab, setTab] = useState<Tab>("overview");
  const query = useApiQuery("getSector", { workspaceId, sectorId });
  const access = useSectorAccess(workspaceId, sectorId);
  useDocumentTitle(query.data?.name ?? shell("route.sector"));

  if (query.isPending) return <ScreenLoading />;
  if (query.isError && query.data === undefined) {
    return (
      <PageError
        heading={shell("route.sector")}
        title={t("sector.failed")}
        error={query.error}
        onRetry={() => void query.refetch()}
      />
    );
  }
  const sector = query.data;
  const props = { workspaceId, sector, access };

  return (
    <div className="page page--wide sector">
      <AppLink className="sector__back" route="sectors" params={{ workspaceId }}>
        <ArrowLeft size={16} aria-hidden="true" />
        {t("sector.back")}
      </AppLink>
      <header className="sector__head">
        <div className="sector__lead">
          <SectorBadge
            name={sector.slug}
            tone={toneOf(sector.id)}
            {...(isPaused(sector) && { pausedLabel: t("state.paused") })}
          />
          <h1 className="page__title">{sector.name}</h1>
          {sector.description !== "" && <p className="page__muted">{sector.description}</p>}
        </div>
        <SectorState sector={sector} />
      </header>
      {isArchived(sector) && <Banner tone="info">{t("sector.archived")}</Banner>}
      <Tabs value={tab} onValueChange={(value) => setTab(TABS.find((each) => each === value) ?? "overview")}>
        <TabsList aria-label={t("sector.tabs")} className="sector__tabs">
          {TABS.map((each) => (
            <TabsTrigger key={each} value={each}>
              {t(`tab.${each}`)}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value="overview" className="sector__panel">
          <Overview {...props} />
        </TabsContent>
        <TabsContent value="processes" className="sector__panel">
          <ProcessesTab {...props} />
        </TabsContent>
        <TabsContent value="knowledge" className="sector__panel">
          <KnowledgeTab {...props} />
        </TabsContent>
        <TabsContent value="decisions" className="sector__panel">
          <DecisionsTab {...props} />
        </TabsContent>
        <TabsContent value="chat" className="sector__panel">
          <ChatTab {...props} />
        </TabsContent>
        <TabsContent value="access" className="sector__panel">
          <AccessTab {...props} />
        </TabsContent>
      </Tabs>
    </div>
  );
}
