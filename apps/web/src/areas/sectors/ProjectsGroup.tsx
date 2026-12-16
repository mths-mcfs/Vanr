// The sector's projects, mounted as a Group beside ProcessesGroup (no tablist/tab inside <main>).
// Lists visible projects linked to this sector with color dot, name, visibility badge, and open task
// count; offers a New project action pre-bound to this sector (inheriting D1 sector visibility) and
// closes/resets the dialog if the sector is archived or creation access is lost (S8).
import { useApiQuery } from "@vanr/client/react";
import { Button, Group, GroupActions, Row } from "@vanr/ui";
import { Lock, Plus } from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { AppLink } from "../../app/navigation.tsx";
import { useMessages } from "../../i18n/react.tsx";
import type { SectorTabProps } from "./access.ts";
import { isArchived } from "./shared.ts";
import { SheetNote, TabState } from "./TabState.tsx";

const LazyNewProjectDialog = lazy(() =>
  import("../work/projects/NewProjectDialog.tsx").then((module) => ({
    default: module.NewProjectDialog,
  })),
);

export function ProjectsGroup({ workspaceId, sector, access }: SectorTabProps) {
  const t = useMessages("sectors");
  const list = useApiQuery("listProjects", { workspaceId, query: { sectorId: sector.id } });
  const [creating, setCreating] = useState(false);
  const newProjectTrigger = useRef<HTMLButtonElement>(null);
  const label = t("projects.title");
  const canCreate = !isArchived(sector) && access.known && access.member && access.error === null;

  // S8: close/reset the New project dialog immediately if the sector is archived or creation access drops.
  useEffect(() => {
    if (creating && !canCreate) setCreating(false);
  }, [canCreate, creating]);

  return (
    <>
      <TabState query={list} label={label} failed={t("projects.failed")}>
        {(rawProjects) => {
          const projects = rawProjects
            .filter((project) => project.archivedAt === null)
            .sort((a, b) => a.position - b.position || a.name.localeCompare(b.name));

          if (projects.length === 0 && !canCreate) {
            return <SheetNote label={label}>{t("projects.empty")}</SheetNote>;
          }

          return (
            <Group label={label} list={false}>
              {projects.length === 0 ? (
                <Row kind="property" className="sector-projects__empty" title={t("projects.empty")} />
              ) : (
                projects.map((project) => (
                  <Row
                    key={project.id}
                    leading={
                      <span className="project-tone-dot" data-tone={project.color} aria-hidden="true" />
                    }
                    title={project.name}
                    detail={
                      <span className="sector-project__visibility">
                        {project.visibility === "private" && <Lock size={12} aria-hidden="true" />}
                        <span>{t(`projects.visibility.${project.visibility}`)}</span>
                      </span>
                    }
                    value={t("projects.openCount", { count: project.openIssueCount ?? 0 })}
                    link={<AppLink route="project" params={{ workspaceId, projectId: project.id }} />}
                  />
                ))
              )}
              {canCreate && (
                <GroupActions>
                  <Button
                    ref={newProjectTrigger}
                    size="sm"
                    variant="quiet"
                    icon={<Plus size={14} />}
                    onClick={() => setCreating(true)}
                  >
                    {t("projects.new")}
                  </Button>
                </GroupActions>
              )}
            </Group>
          );
        }}
      </TabState>
      {creating && canCreate && (
        <Suspense fallback={null}>
          <LazyNewProjectDialog
            workspaceId={workspaceId}
            initialSectorId={sector.id}
            onClose={() => setCreating(false)}
            returnFocus={() => newProjectTrigger.current?.focus()}
          />
        </Suspense>
      )}
    </>
  );
}
