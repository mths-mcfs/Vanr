// Unified project toolbar mounted inside ProjectShell and reusable across List, Board, Calendar,
// and Timeline views: local search (title/#number/tag), project-scoped FilterBuilder, groupBy,
// sortBy, showArchived toggle, and project-scoped saved views (including layout-only views).
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { IssueView } from "@vanr/contract";
import {
  Button,
  Dialog,
  DialogContent,
  Field,
  Input,
  Menu,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
  Select,
  SelectItem,
  Switch,
} from "@vanr/ui";
import { Bookmark, Plus, SlidersHorizontal, Trash2, X } from "lucide-react";
import { type FormEvent, useEffect, useMemo, useState } from "react";
import { useMessages } from "../../../i18n/react.tsx";
import { completeFilter, EMPTY_FILTER, ruleCount } from "../issues/filter.ts";
import { SEARCH_MAX, useActors, useMyId, useOutcome } from "../issues/shared.tsx";
import { FilterBuilder } from "../issues/Views.tsx";
import {
  PROJECT_GROUP_BY,
  PROJECT_SORT_BY,
  PROJECT_VIEWS,
  type ProjectGroupBy,
  type ProjectSortBy,
  type ProjectViewProps,
} from "./ProjectShell.tsx";

const VIEW_NAME_MAX = 60;
const DEFAULT_SAVED_VIEW = "__default";

function parseGroupBy(value: string | null | undefined): ProjectGroupBy {
  return PROJECT_GROUP_BY.find((each) => each === value) ?? "status";
}

function parseSortBy(view: IssueView): ProjectSortBy {
  const first = view.sortBy?.[0]?.key;
  if (first === "updated") return "updatedAt";
  return PROJECT_SORT_BY.find((each) => each === first) ?? "manual";
}

export function ProjectToolbar({
  workspaceId,
  project,
  statuses,
  state,
  onUpdateState,
  canEdit,
  canManage,
  filter,
  onFilterChange,
  activeViewId,
  onActiveViewChange,
  assignablePeople,
}: ProjectViewProps) {
  const t = useMessages("work");
  const common = useMessages("common");
  const myId = useMyId();
  const outcome = useOutcome();
  const actors = useActors(workspaceId);

  const [draftQ, setDraftQ] = useState(state.q);
  const [filterOpen, setFilterOpen] = useState(false);
  const [saveDialogOpen, setSaveDialogOpen] = useState(false);
  const [viewName, setViewName] = useState("");
  const [viewShared, setViewShared] = useState(false);

  useEffect(() => {
    setDraftQ((current) => (current.trim() === state.q ? current : state.q));
  }, [state.q]);

  const fieldsQuery = useApiQuery("listIssueFields", { workspaceId });
  const viewsQuery = useApiQuery("listIssueViews", {
    workspaceId,
    query: { projectId: project.id },
  });

  const invalidates = () => [{ method: "listIssueViews" as const, args: { workspaceId } }];
  const createView = useApiMutation("createIssueView", {
    invalidates,
    onError: (error) => outcome.failed(error),
  });
  const updateView = useApiMutation("updateIssueView", {
    invalidates,
    onError: (error) => outcome.failed(error),
  });
  const deleteView = useApiMutation("deleteIssueView", {
    invalidates,
    onError: (error) => outcome.failed(error),
  });

  const savedViews = viewsQuery.data ?? [];
  const activeView = savedViews.find((each) => each.id === activeViewId) ?? null;
  const activeFilterCount = ruleCount(completeFilter(filter));

  const filterActors = useMemo(
    () => (project.visibility === "private" ? { ...actors, people: assignablePeople } : actors),
    [actors, assignablePeople, project.visibility],
  );

  const canModifyActiveView =
    canEdit && activeView !== null && (activeView.createdBy === myId || (activeView.shared && canManage));

  const applySavedView = (id: string) => {
    if (id === DEFAULT_SAVED_VIEW) {
      onActiveViewChange(null);
      onFilterChange(EMPTY_FILTER);
      onUpdateState({ groupBy: "status", sortBy: "manual" });
      return;
    }
    const target = savedViews.find((each) => each.id === id);
    if (target === undefined) return;
    onActiveViewChange(target.id);
    onFilterChange(target.filter ?? EMPTY_FILTER);
    const nextView = PROJECT_VIEWS.find((each) => each === target.viewType);
    onUpdateState({
      ...(nextView !== undefined && { view: nextView }),
      groupBy: parseGroupBy(target.groupBy),
      sortBy: parseSortBy(target),
    });
  };

  const buildSortPayload = (sortBy: ProjectSortBy) => [
    { key: sortBy, dir: sortBy === "updatedAt" ? ("desc" as const) : ("asc" as const) },
  ];

  const handleSaveNewView = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = viewName.trim();
    if (!canEdit || trimmed === "" || createView.isPending) return;
    createView.mutate(
      {
        workspaceId,
        body: {
          name: trimmed,
          projectId: project.id,
          filter: completeFilter(filter),
          viewType: state.view,
          groupBy: state.groupBy,
          sortBy: buildSortPayload(state.sortBy),
          shared: viewShared,
        },
      },
      {
        onSuccess: (created) => {
          onActiveViewChange(created.id);
          setViewName("");
          setViewShared(false);
          setSaveDialogOpen(false);
          outcome.done(t("views.saved", { name: created.name }));
        },
      },
    );
  };

  const handleUpdateActiveView = () => {
    if (!canModifyActiveView || activeView === null || updateView.isPending) return;
    updateView.mutate(
      {
        workspaceId,
        viewId: activeView.id,
        body: {
          filter: completeFilter(filter),
          viewType: state.view,
          groupBy: state.groupBy,
          sortBy: buildSortPayload(state.sortBy),
        },
      },
      {
        onSuccess: (updated) => {
          outcome.done(t("project.toolbar.viewUpdated", { name: updated.name }));
        },
      },
    );
  };

  const handleDeleteActiveView = () => {
    if (!canModifyActiveView || activeView === null || deleteView.isPending) return;
    deleteView.mutate(
      { workspaceId, viewId: activeView.id },
      {
        onSuccess: () => {
          onActiveViewChange(null);
          outcome.done(t("project.toolbar.viewDeleted"));
        },
      },
    );
  };

  return (
    <div className="project-toolbar" role="toolbar" aria-label={t("project.toolbar.label")}>
      <Input
        size="sm"
        type="search"
        className="project-toolbar__search"
        aria-label={t("project.toolbar.search")}
        placeholder={t("project.toolbar.searchPlaceholder")}
        value={draftQ}
        maxLength={SEARCH_MAX}
        onChange={(event) => {
          const next = event.target.value;
          setDraftQ(next);
          onUpdateState({ q: next });
        }}
      />

      <div className="project-toolbar__controls">
        <Button
          size="sm"
          variant={activeFilterCount > 0 ? "secondary" : "quiet"}
          icon={<SlidersHorizontal size={14} />}
          onClick={() => setFilterOpen(true)}
        >
          {activeFilterCount > 0 ? t("filter.titleCount", { count: activeFilterCount }) : t("filter.title")}
        </Button>

        {activeFilterCount > 0 && (
          <Button
            size="sm"
            variant="ghost"
            icon={<X size={14} />}
            aria-label={t("filter.clear")}
            onClick={() => onFilterChange(EMPTY_FILTER)}
          />
        )}

        <Select
          size="sm"
          className="project-toolbar__select"
          aria-label={t("project.toolbar.groupBy")}
          value={state.groupBy}
          onValueChange={(value) => {
            const groupBy = PROJECT_GROUP_BY.find((each) => each === value);
            if (groupBy !== undefined) onUpdateState({ groupBy });
          }}
        >
          {PROJECT_GROUP_BY.map((option) => (
            <SelectItem key={option} value={option}>
              {t(`project.toolbar.group.${option}`)}
            </SelectItem>
          ))}
        </Select>

        <Select
          size="sm"
          className="project-toolbar__select"
          aria-label={t("project.toolbar.sortBy")}
          value={state.sortBy}
          onValueChange={(value) => {
            const sortBy = PROJECT_SORT_BY.find((each) => each === value);
            if (sortBy !== undefined) onUpdateState({ sortBy });
          }}
        >
          {PROJECT_SORT_BY.map((option) => (
            <SelectItem key={option} value={option}>
              {t(`project.toolbar.sort.${option}`)}
            </SelectItem>
          ))}
        </Select>

        <div className="project-toolbar__archived">
          <Switch
            label={t("project.toolbar.showArchived")}
            checked={state.showArchived}
            onCheckedChange={(checked) => onUpdateState({ showArchived: checked })}
          />
        </div>

        <Menu>
          <MenuTrigger asChild>
            <Button
              size="sm"
              variant={activeView !== null ? "secondary" : "quiet"}
              icon={<Bookmark size={14} />}
            >
              {activeView !== null ? activeView.name : t("project.toolbar.savedViews")}
            </Button>
          </MenuTrigger>
          <MenuContent align="end" className="work-views">
            <MenuLabel>{t("project.toolbar.savedViews")}</MenuLabel>
            <MenuRadioGroup value={activeViewId ?? DEFAULT_SAVED_VIEW} onValueChange={applySavedView}>
              <MenuRadioItem value={DEFAULT_SAVED_VIEW}>{t("project.toolbar.defaultView")}</MenuRadioItem>
              {savedViews.map((view) => (
                <MenuRadioItem key={view.id} value={view.id}>
                  {view.shared ? `${view.name} · ${t("views.sharedTag")}` : view.name}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
            {canEdit && (
              <>
                <MenuSeparator />
                <MenuItem icon={<Plus size={14} />} onSelect={() => setSaveDialogOpen(true)}>
                  {t("project.toolbar.saveView")}
                </MenuItem>
                {canModifyActiveView && (
                  <>
                    <MenuItem icon={<Bookmark size={14} />} onSelect={handleUpdateActiveView}>
                      {t("views.update")}
                    </MenuItem>
                    <MenuItem icon={<Trash2 size={14} />} tone="danger" onSelect={handleDeleteActiveView}>
                      {t("views.delete")}
                    </MenuItem>
                  </>
                )}
              </>
            )}
          </MenuContent>
        </Menu>
      </div>

      {filterOpen && (
        <Dialog open onOpenChange={(next) => !next && setFilterOpen(false)}>
          <DialogContent
            size="lg"
            title={t("filter.title")}
            closeLabel={common("action.close")}
            footer={
              <>
                {activeFilterCount > 0 && (
                  <Button variant="secondary" onClick={() => onFilterChange(EMPTY_FILTER)}>
                    {t("filter.clear")}
                  </Button>
                )}
                <Button variant="primary" onClick={() => setFilterOpen(false)}>
                  {t("filter.apply")}
                </Button>
              </>
            }
          >
            <FilterBuilder
              filter={filter}
              onChange={onFilterChange}
              ctx={{
                fields: fieldsQuery.data ?? [],
                columns: statuses,
                actors: filterActors,
              }}
            />
          </DialogContent>
        </Dialog>
      )}

      {saveDialogOpen && (
        <Dialog open onOpenChange={(next) => !next && setSaveDialogOpen(false)}>
          <DialogContent
            size="sm"
            title={t("project.toolbar.saveViewTitle")}
            closeLabel={common("action.close")}
          >
            <form className="project-toolbar__view-form" onSubmit={handleSaveNewView}>
              <Field label={t("project.toolbar.viewName")} required>
                <Input
                  autoFocus
                  value={viewName}
                  maxLength={VIEW_NAME_MAX}
                  placeholder={t("project.toolbar.viewNamePlaceholder")}
                  disabled={!canEdit || createView.isPending}
                  onChange={(event) => setViewName(event.target.value)}
                />
              </Field>
              <Switch
                label={t("project.toolbar.viewShared")}
                checked={viewShared}
                disabled={!canEdit || createView.isPending}
                onCheckedChange={setViewShared}
              />
              <div className="project-toolbar__view-actions">
                <Button
                  type="button"
                  variant="secondary"
                  disabled={createView.isPending}
                  onClick={() => setSaveDialogOpen(false)}
                >
                  {common("action.cancel")}
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  disabled={!canEdit || viewName.trim() === "" || createView.isPending}
                  loading={createView.isPending}
                >
                  {t("views.save")}
                </Button>
              </div>
            </form>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
