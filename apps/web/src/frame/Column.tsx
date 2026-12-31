import "../styles/projects.css";
import { useApiQuery } from "@vanr/client/react";
import type { Agent, Project, Sector, WorkingRun, WorkspaceSummary } from "@vanr/contract";
import { AgentSigil, Button, Icon, Popover, PopoverContent, PopoverTrigger, type SectorTone } from "@vanr/ui";
import { ChevronDown, ChevronRight, Lock, Plus } from "lucide-react";
import {
  type ComponentType,
  lazy,
  type ReactNode,
  Suspense,
  use,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { loadSidebarSlot, type SidebarSlot } from "../app/areas.ts";
import { AppLink, useGo } from "../app/navigation.tsx";
import { isArchived, isPaused, toneOf } from "../areas/sectors/shared.ts";
import { useMessages } from "../i18n/react.tsx";
import type { RouteId } from "../routes.ts";
import { useCurrentParam, useCurrentRouteId } from "./hooks.ts";
import { Personalize } from "./Personalize.tsx";
import { runBadge } from "./RunControls.tsx";
import {
  type AreaRoute,
  canOpenSettingsSection,
  canSeeSkillsInNav,
  type PlaceId,
  placeOf,
  visibleSettingsFor,
} from "./sections.ts";

export type ColumnProps = {
  workspace: WorkspaceSummary;
  principal: Agent | undefined;
  runs: readonly WorkingRun[];
  openRunPanel: (runId: string) => void;
  openRun: string | undefined;
  panelId: string;
};

export function Column(props: ColumnProps) {
  const routeId = useCurrentRouteId();
  const place: PlaceId = placeOf(routeId)?.id ?? "scout";
  const workspaceId = props.workspace.id;
  return (
    <div className="col">
      {place === "scout" && <ScoutColumn {...props} />}
      {place === "decisions" && <DecisionsColumn workspaceId={workspaceId} routeId={routeId} />}
      {place === "debates" && <DebatesColumn workspaceId={workspaceId} routeId={routeId} />}
      {place === "sectors" && <SectorsColumn workspaceId={workspaceId} />}
      {place === "conversations" && <ConversationsColumn workspaceId={workspaceId} />}
      {place === "work" && <WorkColumn key={workspaceId} workspaceId={workspaceId} />}
      {place === "knowledge" && <KnowledgeColumn workspaceId={workspaceId} />}
      {place === "settings" && (
        <SettingsColumn workspace={props.workspace} principal={props.principal} routeId={routeId} />
      )}
    </div>
  );
}

function Head({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="col__head">
      <h2 className="col__title">{children}</h2>
      {action}
    </div>
  );
}

function Group({ label, className, children }: { label?: string; className?: string; children: ReactNode }) {
  const id = useId();
  return (
    <section
      className={className === undefined ? "col__group" : `col__group ${className}`}
      {...(label !== undefined && { "aria-labelledby": id })}
    >
      {label !== undefined && (
        <h3 className="col__label" id={id}>
          {label}
        </h3>
      )}
      {children}
    </section>
  );
}

function Items({ children }: { children: ReactNode }) {
  return <ul className="col__items">{children}</ul>;
}

function Item({
  route,
  workspaceId,
  current,
  search,
  children,
}: {
  route: AreaRoute;
  workspaceId: string;
  current?: boolean;
  search?: Record<string, string>;
  children: ReactNode;
}) {
  return (
    <li>
      <AppLink
        className="col__item"
        route={route}
        params={{ workspaceId }}
        {...(search !== undefined && { search })}
        {...(current !== undefined && { current })}
      >
        {children}
      </AppLink>
    </li>
  );
}

const slots = new Map<SidebarSlot, Promise<ComponentType | undefined>>();

function AreaSlot({ slot, reserved }: { slot: SidebarSlot; reserved?: string }) {
  let pending = slots.get(slot);
  if (pending === undefined) {
    pending = loadSidebarSlot(slot);
    slots.set(slot, pending);
  }
  const List = use(pending);
  if (List === undefined) return reserved === undefined ? null : <p className="col__quiet">{reserved}</p>;
  return <List />;
}

function ScoutColumn({ workspace, principal, runs, openRunPanel, openRun, panelId }: ColumnProps) {
  const t = useMessages("shell");
  const chat = useMessages("chat");
  const go = useGo();
  const workspaceId = workspace.id;
  const name = principal?.name ?? t("rail.scout");
  return (
    <>
      <Head
        action={
          <Button
            variant="secondary"
            size="sm"
            className="col__add"
            icon={<Icon icon={Plus} />}
            aria-label={t("scout.new")}
            onClick={() => void go("principal", { workspaceId })}
          />
        }
      >
        {principal !== undefined && (
          <AgentSigil agentId={principal.id} name="" size="sm" aria-hidden="true" />
        )}
        <span>{name}</span>
      </Head>
      {runs.length > 0 && (
        <Group label={t("scout.running")}>
          <Items>
            {runs.map((run) => (
              <li key={run.runId}>
                <button
                  type="button"
                  className="col__item col__item--two"
                  aria-expanded={openRun === run.runId}
                  aria-controls={openRun === run.runId ? panelId : undefined}
                  onClick={() => openRunPanel(run.runId)}
                >
                  <span className="col__item-head">
                    <span className="col__name">{run.what || t("run.panel")}</span>
                    <span className="col__live" aria-hidden="true" />
                  </span>
                  <span className="col__item-sub">{chat(runBadge(run.status).label)}</span>
                </button>
              </li>
            ))}
          </Items>
        </Group>
      )}
      <Group label={t("scout.conversations")}>
        <Suspense fallback={null}>
          <AreaSlot slot="sidebarThreads" reserved={t("threads.reserved")} />
        </Suspense>
      </Group>
    </>
  );
}

function DecisionsColumn({ workspaceId, routeId }: { workspaceId: string; routeId: RouteId | undefined }) {
  const t = useMessages("shell");
  const status = useCurrentParam("status");
  const queue = routeId === "decisions" || routeId === "decision";
  return (
    <>
      <Head>{t("rail.decisions")}</Head>
      <Group>
        <Items>
          <Item route="decisions" workspaceId={workspaceId} current={queue && status !== "closed"}>
            {t("decisions.waiting")}
          </Item>
          <Item
            route="decisions"
            workspaceId={workspaceId}
            search={{ status: "closed" }}
            current={routeId === "decisions" && status === "closed"}
          >
            {t("decisions.decided")}
          </Item>
          <Item route="approvals" workspaceId={workspaceId}>
            {t("route.approvals")}
          </Item>
          <Item route="proposals" workspaceId={workspaceId}>
            {t("route.proposals")}
          </Item>
        </Items>
      </Group>
    </>
  );
}

function DebatesColumn({ workspaceId, routeId }: { workspaceId: string; routeId: RouteId | undefined }) {
  const t = useMessages("shell");
  const go = useGo();
  const filter = useCurrentParam("filter");
  const view = useCurrentParam("view");
  const mine = useCurrentParam("mine");
  const onList = routeId === "debates";
  return (
    <>
      <Head
        action={
          <Button
            variant="secondary"
            size="sm"
            className="col__add"
            icon={<Icon icon={Plus} />}
            aria-label={t("debates.new")}
            onClick={() => void go("debates", { workspaceId }, { search: { view: "new" } })}
          />
        }
      >
        {t("rail.debates")}
      </Head>
      <Group>
        <Items>
          <Item
            route="debates"
            workspaceId={workspaceId}
            current={
              (onList || routeId === "debate") && view === undefined && filter === undefined && mine !== "1"
            }
          >
            {t("debates.all")}
          </Item>
          <Item
            route="debates"
            workspaceId={workspaceId}
            search={{ filter: "waiting" }}
            current={onList && view === undefined && filter === "waiting"}
          >
            {t("debates.waiting")}
          </Item>
          <Item
            route="debates"
            workspaceId={workspaceId}
            search={{ filter: "running" }}
            current={onList && view === undefined && filter === "running"}
          >
            {t("debates.running")}
          </Item>
          <Item
            route="debates"
            workspaceId={workspaceId}
            search={{ filter: "concluded" }}
            current={onList && view === undefined && filter === "concluded"}
          >
            {t("debates.concluded")}
          </Item>
          <Item
            route="debates"
            workspaceId={workspaceId}
            search={{ view: "metrics" }}
            current={onList && view === "metrics"}
          >
            {t("debates.metrics")}
          </Item>
        </Items>
      </Group>
    </>
  );
}

function SectorsColumn({ workspaceId }: { workspaceId: string }) {
  const t = useMessages("shell");
  const sectors = useApiQuery("listSectors", { workspaceId, query: { archived: "1" } });
  const live = (sectors.data ?? [])
    .filter((sector) => !isArchived(sector))
    .sort((a, b) => a.name.localeCompare(b.name));
  return (
    <>
      <Head>{t("rail.sectors")}</Head>
      {live.length > 0 && (
        <Group>
          <Items>
            {live.map((sector) => (
              <li key={sector.id}>
                <AppLink className="col__item" route="sector" params={{ workspaceId, sectorId: sector.id }}>
                  <span className="col__tone" data-tone={toneOf(sector.id)} aria-hidden="true" />
                  <span className="col__name">{sector.name}</span>
                  {isPaused(sector) && <span className="col__meta">{t("sectors.paused")}</span>}
                </AppLink>
              </li>
            ))}
          </Items>
        </Group>
      )}
      <Group label={t("sectors.across")}>
        <Items>
          <Item route="processes" workspaceId={workspaceId}>
            {t("route.processes")}
          </Item>
          <Item route="routines" workspaceId={workspaceId}>
            {t("route.routines")}
          </Item>
          <Item route="debates" workspaceId={workspaceId}>
            {t("route.debates")}
          </Item>
        </Items>
      </Group>
    </>
  );
}

function ConversationsColumn({ workspaceId }: { workspaceId: string }) {
  const t = useMessages("shell");
  return (
    <>
      <Head>{t("rail.conversations")}</Head>
      <section className="col__group" aria-label={t("channels.title")}>
        <Suspense fallback={null}>
          <AreaSlot slot="sidebarChannels" reserved={t("channels.reserved")} />
        </Suspense>
      </section>
      <Group>
        <Items>
          <Item route="threads" workspaceId={workspaceId}>
            {t("conversations.threads")}
          </Item>
          <Item route="desk" workspaceId={workspaceId}>
            {t("route.desk")}
          </Item>
        </Items>
      </Group>
    </>
  );
}

type ProjectSpaceGroup = {
  readonly key: string;
  readonly label: string;
  readonly tone?: SectorTone;
  readonly projects: readonly Project[];
};

const LazyNewProjectDialog = lazy(() =>
  import("../areas/work/projects/NewProjectDialog.tsx").then((module) => ({
    default: module.NewProjectDialog,
  })),
);

function WorkColumn({ workspaceId, onNewProject }: { workspaceId: string; onNewProject?: () => void }) {
  const t = useMessages("shell");
  const projects = useApiQuery("listProjects", { workspaceId });
  const sectors = useApiQuery("listSectors", { workspaceId, query: { archived: "1" } });
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [creatingProject, setCreatingProject] = useState(false);
  const newProjectTrigger = useRef<HTMLButtonElement>(null);

  const { groups, total } = useMemo(() => {
    const liveSectors = new Map<string, Sector>();
    for (const sector of sectors.data ?? []) {
      if (!isArchived(sector)) liveSectors.set(sector.id, sector);
    }
    const liveProjects = (projects.data ?? [])
      .filter((project) => project.archivedAt === null)
      .sort((a, b) => a.position - b.position || a.name.localeCompare(b.name));

    const bySector = new Map<string, { sector: Sector; projects: Project[] }>();
    const general: Project[] = [];
    for (const project of liveProjects) {
      const sector = project.sectorId === null ? undefined : liveSectors.get(project.sectorId);
      if (sector !== undefined) {
        const entry = bySector.get(sector.id);
        if (entry === undefined) bySector.set(sector.id, { sector, projects: [project] });
        else entry.projects.push(project);
      } else {
        general.push(project);
      }
    }

    const next: ProjectSpaceGroup[] = [...bySector.values()]
      .map(({ sector, projects: list }) => ({
        key: `sector:${sector.id}`,
        label: sector.name,
        tone: toneOf(sector.id),
        projects: list,
      }))
      .sort((a, b) => a.label.localeCompare(b.label));

    if (general.length > 0) {
      next.push({ key: "general", label: t("work.general"), projects: general });
    }
    return { groups: next, total: liveProjects.length };
  }, [projects.data, sectors.data, t]);

  const toggle = (key: string) =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  return (
    <>
      <Head
        action={
          <Button
            ref={newProjectTrigger}
            variant="secondary"
            size="sm"
            className="col__add"
            icon={<Icon icon={Plus} />}
            aria-label={t("work.newProject")}
            onClick={onNewProject ?? (() => setCreatingProject(true))}
          />
        }
      >
        {t("rail.work")}
      </Head>
      <Group>
        <Items>
          <Item route="myWork" workspaceId={workspaceId}>
            {t("route.myWork")}
          </Item>
          <Item route="issues" workspaceId={workspaceId}>
            {t("route.issues")}
          </Item>
          <Item route="calendar" workspaceId={workspaceId}>
            {t("route.calendar")}
          </Item>
        </Items>
      </Group>
      <Group label={t("work.projects")}>
        {projects.isSuccess && total === 0 ? (
          <p className="col__quiet">{t("work.noProjects")}</p>
        ) : (
          groups.length > 0 && (
            <ul className="work-col__spaces">
              {groups.map((group) => (
                <WorkSpaceBranch
                  key={group.key}
                  workspaceId={workspaceId}
                  group={group}
                  open={!collapsed.has(group.key)}
                  onToggle={() => toggle(group.key)}
                />
              ))}
            </ul>
          )
        )}
      </Group>
      <Group className="work-col__foot">
        <Items>
          <Item route="assignments" workspaceId={workspaceId}>
            {t("route.assignments")}
          </Item>
        </Items>
      </Group>
      {creatingProject && onNewProject === undefined && (
        <Suspense fallback={null}>
          <LazyNewProjectDialog
            workspaceId={workspaceId}
            onClose={() => setCreatingProject(false)}
            returnFocus={() => newProjectTrigger.current?.focus()}
          />
        </Suspense>
      )}
    </>
  );
}

function WorkSpaceBranch({
  workspaceId,
  group,
  open,
  onToggle,
}: {
  workspaceId: string;
  group: ProjectSpaceGroup;
  open: boolean;
  onToggle: () => void;
}) {
  const t = useMessages("shell");
  const listId = useId();
  return (
    <li>
      <button
        type="button"
        className="work-col__space"
        aria-expanded={open}
        aria-controls={listId}
        aria-label={
          open ? t("work.collapseSpace", { name: group.label }) : t("work.expandSpace", { name: group.label })
        }
        onClick={onToggle}
      >
        <Icon icon={open ? ChevronDown : ChevronRight} size="sm" className="work-col__chevron" />
        {group.tone !== undefined && <span className="col__tone" data-tone={group.tone} aria-hidden="true" />}
        <span className="col__name">{group.label}</span>
      </button>
      {open && (
        <ul id={listId} className="col__items work-col__projects">
          {group.projects.map((project) => (
            <li key={project.id}>
              <AppLink
                className="col__item work-col__project"
                route="project"
                params={{ workspaceId, projectId: project.id }}
              >
                <span className="col__tone" data-tone={project.color} aria-hidden="true" />
                <span className="col__name">{project.name}</span>
                {project.visibility === "private" && (
                  <Lock size={12} className="work-col__lock" role="img" aria-label={t("work.private")} />
                )}
                {project.openIssueCount !== undefined && project.openIssueCount > 0 && (
                  <span className="col__meta work-col__count">
                    <span aria-hidden="true">{project.openIssueCount}</span>
                    <span className="vr-visually-hidden">
                      {t("work.openCount", { count: project.openIssueCount })}
                    </span>
                  </span>
                )}
              </AppLink>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

function KnowledgeColumn({ workspaceId }: { workspaceId: string }) {
  const t = useMessages("shell");
  const routes: readonly AreaRoute[] = ["wiki", "files", "bases", "search"];
  return (
    <>
      <Head>{t("rail.knowledge")}</Head>
      <Group>
        <Items>
          {routes.map((route) => (
            <Item key={route} route={route} workspaceId={workspaceId}>
              {t(`route.${route}`)}
            </Item>
          ))}
        </Items>
      </Group>
      <section className="col__group wiki-side__slot" aria-label={t("route.wiki")}>
        <Suspense fallback={null}>
          <AreaSlot slot="sidebarWiki" />
        </Suspense>
      </section>
    </>
  );
}

function SettingsColumn({
  workspace,
  principal,
  routeId,
}: {
  workspace: WorkspaceSummary;
  principal: Agent | undefined;
  routeId: RouteId | undefined;
}) {
  const t = useMessages("shell");
  const open = useCurrentParam("section");
  const workspaceId = workspace.id;
  const section = (name: string) => routeId === "settings" && open === name;
  const inside: Partial<Record<string, readonly RouteId[]>> = {
    agent: ["agent", "agentMemory"],
    runners: ["runner"],
  };
  return (
    <>
      <Head>{t("rail.settings")}</Head>
      <Group>
        <Items>
          {visibleSettingsFor(workspace.role).map((name) => (
            <li key={name}>
              <AppLink
                className="col__item"
                route="settings"
                params={{ workspaceId, section: name }}
                current={section(name) || (routeId !== undefined && (inside[name] ?? []).includes(routeId))}
              >
                {name === "agent" && principal !== undefined ? principal.name : t(`settings.${name}`)}
              </AppLink>
            </li>
          ))}
          {canSeeSkillsInNav(workspace.role) && (
            <Item route="skills" workspaceId={workspaceId}>
              {t("route.skills")}
            </Item>
          )}
        </Items>
      </Group>
      <Group label={t("settings.you")}>
        <Items>
          {canOpenSettingsSection(workspace.role, "profile") && (
            <li>
              <AppLink
                className="col__item"
                route="settings"
                params={{ workspaceId, section: "profile" }}
                current={section("profile")}
              >
                {t("settings.profile")}
              </AppLink>
            </li>
          )}
          <Item route="notificationSettings" workspaceId={workspaceId}>
            {t("route.notificationSettings")}
          </Item>
          <li>
            <Popover>
              <PopoverTrigger asChild>
                <button type="button" className="col__item">
                  {t("settings.appearance")}
                </button>
              </PopoverTrigger>
              <PopoverContent aria-label={t("look.title")} side="right" align="start">
                <Personalize />
              </PopoverContent>
            </Popover>
          </li>
        </Items>
      </Group>
    </>
  );
}
