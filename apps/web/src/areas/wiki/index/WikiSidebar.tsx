// Notion-style wiki sidebar tree rendered inside the Knowledge column:
// inline quick filter, deduplicated favorites & pinned section, nested page hierarchy with
// workspace-scoped localStorage expansion persistence, active-page ancestor auto-expansion,
// instant `+` creation (root, folder, and subpage with restricted access inheritance), and
// `@dnd-kit/react` drag-and-drop nesting, unnesting, and sibling reordering with optimistic
// updates and rollback on error.
//
// Invariant (#386): must NOT import Milkdown, ProseMirror, Yjs, Hocuspocus, Page.tsx, or Editor.tsx.
import { Accessibility, Feedback, PointerActivationConstraints, PointerSensor } from "@dnd-kit/dom";
import { DragDropProvider, useDraggable, useDroppable } from "@dnd-kit/react";
import { useQueryClient } from "@tanstack/react-query";
import { type KeyPrefix, prefixKey, useApiQuery, useVanrClient } from "@vanr/client/react";
import {
  can,
  type WikiAccess,
  type WikiAccessInput,
  type WikiMoveInput,
  type WikiPageSummary,
} from "@vanr/contract";
import { Icon, Skeleton } from "@vanr/ui";
import {
  ChevronDown,
  ChevronRight,
  FileText,
  Folder,
  GripVertical,
  Lock,
  Pin,
  Plus,
  Star,
  X,
} from "lucide-react";
import { type ComponentProps, memo, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { useRuntime } from "../../../app/context.tsx";
import { AppLink, useGo, useRouteParams } from "../../../app/navigation.tsx";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useCurrentParam, useCurrentRouteId } from "../../../frame/hooks.ts";
import { useMessages } from "../../../i18n/react.tsx";
import { readStored, STORAGE_KEYS, writeStored } from "../../../platform/storage.ts";
import { markNewlyCreated, REFRESH_MS, useRole } from "../shared.tsx";
import {
  buildPageTree,
  canMoveUnder,
  comparePages,
  filterPageTree,
  findPageAncestorIds,
  folderNodeId,
  type PageTreeFolderNode,
  type PageTreeNode,
  type PageTreePageNode,
  pageIdOf,
  planSiblingReorder,
  resolveEffectiveParents,
} from "./tree.ts";

const MAX_DEPTH = 6;
const EMPTY_PAGES: readonly WikiPageSummary[] = [];
const ROOT_DROP_ID = "wiki-root";
const ExpandedSchema = z.array(z.string());

const SENSORS = [
  PointerSensor.configure({
    activationConstraints: (event) =>
      event.pointerType === "touch"
        ? [new PointerActivationConstraints.Delay({ value: 250, tolerance: 5 })]
        : [new PointerActivationConstraints.Distance({ value: 5 })],
  }),
];

type Plugins = Exclude<ComponentProps<typeof DragDropProvider>["plugins"], undefined>;
const PLUGINS: Plugins = (defaults) =>
  defaults.flatMap((plugin) =>
    plugin === Accessibility
      ? []
      : [plugin === Feedback ? Feedback.configure({ dropAnimation: null }) : plugin],
  );

type DropPosition = "before" | "inside" | "after";

type DropTarget =
  | { readonly kind: "root" }
  | { readonly kind: "folder"; readonly path: string }
  | {
      readonly kind: "page";
      readonly targetId: string;
      readonly position: DropPosition;
      readonly parentId: string | null;
      readonly folder: string;
    };

function accessInputFrom(access: WikiAccess | null): WikiAccessInput | undefined {
  if (access === null) return undefined;
  if (access.kind === "channel") return { kind: "channel", channelId: access.channelId };
  return {
    kind: "private",
    userIds: access.people.map((person) => person.id),
    agentIds: access.agents.map((agent) => agent.id),
  };
}

function expandedStorageKey(workspaceId: string): string {
  return `${STORAGE_KEYS.wikiTreeExpanded}.${workspaceId}`;
}

export function WikiSidebar() {
  const { workspaceId } = useRouteParams("home");
  return <WorkspaceWikiSidebar key={workspaceId} workspaceId={workspaceId} />;
}

function WorkspaceWikiSidebar({ workspaceId }: { workspaceId: string }) {
  const t = useMessages("wiki");
  const describe = useErrorMessage("wiki");
  const { store } = useRuntime();
  const client = useVanrClient();
  const queries = useQueryClient();
  const go = useGo();
  const { role } = useRole(workspaceId);
  const canWrite = can(role, "post");
  const isAdmin = can(role, "configure");

  const routeId = useCurrentRouteId();
  const pageIdParam = useCurrentParam("pageId");
  const activeSlug = routeId === "wikiPage" ? pageIdParam : undefined;

  const list = useApiQuery("listWikiPages", { workspaceId }, { refetchInterval: REFRESH_MS });
  const pages = list.data ?? EMPTY_PAGES;

  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);
  const creatingRef = useRef(false);
  const [actionError, setActionError] = useState<unknown>(null);

  const storageKey = expandedStorageKey(workspaceId);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => {
    const saved = readStored(store, storageKey, ExpandedSchema);
    return new Set(saved ?? []);
  });

  const persistExpanded = useCallback(
    (next: ReadonlySet<string>) => {
      writeStored(store, storageKey, [...next]);
    },
    [storageKey, store],
  );

  const toggleExpand = useCallback(
    (nodeId: string) => {
      setExpanded((prev) => {
        const next = new Set(prev);
        if (!next.delete(nodeId)) next.add(nodeId);
        persistExpanded(next);
        return next;
      });
    },
    [persistExpanded],
  );

  const ensureExpanded = useCallback(
    (ids: readonly string[]) => {
      if (ids.length === 0) return;
      setExpanded((prev) => {
        let changed = false;
        const next = new Set(prev);
        for (const id of ids) {
          if (!next.has(id)) {
            next.add(id);
            changed = true;
          }
        }
        if (!changed) return prev;
        persistExpanded(next);
        return next;
      });
    },
    [persistExpanded],
  );

  const pagesById = useMemo(() => {
    const map = new Map<string, WikiPageSummary>();
    for (const page of pages) map.set(pageIdOf(page), page);
    return map;
  }, [pages]);

  const effectiveParentById = useMemo(() => resolveEffectiveParents(pages), [pages]);
  const fullTree = useMemo(() => buildPageTree(pages), [pages]);
  const filtering = query.trim() !== "";
  const visibleTree = useMemo(
    () => (filtering ? filterPageTree(fullTree, query) : fullTree),
    [filtering, fullTree, query],
  );

  // Auto-expand ancestors of the active page whenever the active page or its path changes,
  // without fighting manual collapse afterwards.
  const autoExpandedKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (activeSlug === undefined || fullTree.length === 0) return;
    const ancestors = findPageAncestorIds(fullTree, activeSlug);
    const key = `${activeSlug}\0${ancestors.join("\0")}`;
    if (autoExpandedKeyRef.current === key) return;
    autoExpandedKeyRef.current = key;
    if (ancestors.length > 0) ensureExpanded(ancestors);
  }, [activeSlug, ensureExpanded, fullTree]);

  // Favorites and pinned pages: deduplicated within the top section (favorites first, then pinned).
  const { quickAccess, quickAccessLabel } = useMemo(() => {
    const favorites: WikiPageSummary[] = [];
    const pinnedOnly: WikiPageSummary[] = [];
    for (const page of pages) {
      if (page.favorited === true) favorites.push(page);
      else if (page.pinned) pinnedOnly.push(page);
    }
    favorites.sort(comparePages);
    pinnedOnly.sort(comparePages);
    const label =
      favorites.length > 0 && pinnedOnly.length > 0
        ? t("sidebar.favoritesAndPinned")
        : favorites.length > 0
          ? t("sidebar.favorites")
          : t("sidebar.pinned");
    return { quickAccess: [...favorites, ...pinnedOnly], quickAccessLabel: label };
  }, [pages, t]);

  const pagesKey = useMemo(
    () => prefixKey(client, { method: "listWikiPages", args: { workspaceId } } as KeyPrefix),
    [client, workspaceId],
  );

  const createPage = useCallback(
    async (target?: { parent?: WikiPageSummary; folder?: string }) => {
      if (!canWrite || creatingRef.current) return;
      if (target?.parent?.locked && !isAdmin) return;
      creatingRef.current = true;
      setCreating(true);
      setActionError(null);
      try {
        let access: WikiAccessInput | undefined;
        if (target?.parent?.restricted) {
          const detail = await client.api.getWikiPage({ workspaceId, pageId: target.parent.slug });
          access = accessInputFrom(detail.access);
        }
        const folder = target?.parent !== undefined ? target.parent.folder : target?.folder;
        const created = await client.api.createWikiPage({
          workspaceId,
          body: {
            ...(target?.parent !== undefined && { parentId: pageIdOf(target.parent) }),
            ...(folder !== undefined && folder !== "" && { folder }),
            ...(access !== undefined && { access }),
          },
        });
        if (target?.parent !== undefined) ensureExpanded([pageIdOf(target.parent)]);
        else if (folder !== undefined && folder !== "") ensureExpanded([folderNodeId(folder)]);
        await queries.invalidateQueries({ queryKey: pagesKey });
        markNewlyCreated(workspaceId, created.slug);
        void go("wikiPage", { workspaceId, pageId: created.slug }, { search: { mode: "edit" } });
      } catch (error) {
        setActionError(error);
      } finally {
        creatingRef.current = false;
        setCreating(false);
      }
    },
    [canWrite, client.api, ensureExpanded, go, isAdmin, pagesKey, queries, workspaceId],
  );

  // ---------- Drag and drop ----------
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);
  const dropTargetRef = useRef<DropTarget | null>(null);

  const updateDropTarget = useCallback((next: DropTarget | null) => {
    dropTargetRef.current = next;
    setDropTarget((prev) => {
      if (prev === null && next === null) return prev;
      if (prev !== null && next !== null && prev.kind === next.kind) {
        if (prev.kind === "root" && next.kind === "root") return prev;
        if (prev.kind === "folder" && next.kind === "folder" && prev.path === next.path) return prev;
        if (
          prev.kind === "page" &&
          next.kind === "page" &&
          prev.targetId === next.targetId &&
          prev.position === next.position
        )
          return prev;
      }
      return next;
    });
  }, []);

  const resolveDropAt = useCallback(
    (draggedId: string, point: { x: number; y: number }, fallbackTargetId?: string): DropTarget | null => {
      const elements =
        typeof document.elementsFromPoint === "function" ? document.elementsFromPoint(point.x, point.y) : [];
      for (const el of elements) {
        const dropEl = el instanceof HTMLElement ? el.closest<HTMLElement>("[data-wiki-drop]") : null;
        if (dropEl === null) continue;
        const kind = dropEl.dataset.wikiDrop;
        if (kind === "root") {
          return canMoveUnder(pages, draggedId, null) ? { kind: "root" } : null;
        }
        if (kind === "folder") {
          const folderPath = dropEl.dataset.wikiFolder;
          if (folderPath === undefined) continue;
          return canMoveUnder(pages, draggedId, null) ? { kind: "folder", path: folderPath } : null;
        }
        if (kind === "page") {
          const targetId = dropEl.dataset.wikiPageId;
          if (targetId === undefined || targetId === draggedId) return null;
          const targetPage = pagesById.get(targetId);
          if (targetPage === undefined) return null;
          const rect = dropEl.getBoundingClientRect();
          let position: DropPosition = "inside";
          if (rect.height > 0) {
            const ratio = (point.y - rect.top) / rect.height;
            if (ratio < 0.25) position = "before";
            else if (ratio > 0.75) position = "after";
          }
          const parentId = position === "inside" ? targetId : (effectiveParentById.get(targetId) ?? null);
          if (!canMoveUnder(pages, draggedId, parentId)) return null;
          return {
            kind: "page",
            targetId,
            position,
            parentId,
            folder: parentId === null ? targetPage.folder : "",
          };
        }
      }

      if (fallbackTargetId === ROOT_DROP_ID) {
        return canMoveUnder(pages, draggedId, null) ? { kind: "root" } : null;
      }
      if (fallbackTargetId?.startsWith("folder:")) {
        const path = fallbackTargetId.slice("folder:".length);
        return canMoveUnder(pages, draggedId, null) ? { kind: "folder", path } : null;
      }
      if (fallbackTargetId?.startsWith("page:")) {
        const targetId = fallbackTargetId.slice("page:".length);
        const targetPage = pagesById.get(targetId);
        if (targetId === draggedId || targetPage === undefined) return null;
        if (!canMoveUnder(pages, draggedId, targetId)) return null;
        return { kind: "page", targetId, position: "inside", parentId: targetId, folder: "" };
      }
      return null;
    },
    [effectiveParentById, pages, pagesById],
  );

  const commitDrop = useCallback(
    async (draggedId: string, target: DropTarget) => {
      const dragged = pagesById.get(draggedId);
      if (dragged === undefined) return;
      if (dragged.locked && !isAdmin) return;

      let nextParentId: string | null = null;
      let nextFolder: string | undefined;
      let moveBody: WikiMoveInput;
      let siblingUpdates: readonly {
        readonly id: string;
        readonly slug: string;
        readonly sortOrder: number;
      }[] = [];

      if (target.kind === "root") {
        nextParentId = null;
        nextFolder = "";
        if ((dragged.parentId ?? null) === null && dragged.folder === "") return;
        moveBody = {
          parentId: null,
          ...(dragged.folder !== "" && { folder: "" }),
        };
      } else if (target.kind === "folder") {
        nextParentId = null;
        nextFolder = target.path;
        if ((dragged.parentId ?? null) === null && dragged.folder === target.path) return;
        moveBody = { parentId: null, folder: target.path };
      } else if (target.position === "inside") {
        if (!canMoveUnder(pages, draggedId, target.targetId)) return;
        if ((dragged.parentId ?? null) === target.targetId) return;
        nextParentId = target.targetId;
        moveBody = { parentId: target.targetId };
      } else {
        if (!canMoveUnder(pages, draggedId, target.parentId)) return;
        nextParentId = target.parentId;
        if (target.parentId === null) nextFolder = target.folder;
        const siblings = pages
          .filter((each) => {
            const eachParent = effectiveParentById.get(pageIdOf(each)) ?? null;
            if (eachParent !== target.parentId) return false;
            return target.parentId !== null || each.folder === target.folder;
          })
          .sort(comparePages);
        const siblingsWithoutDragged = siblings.filter((each) => pageIdOf(each) !== draggedId);
        const anchorIndex = siblingsWithoutDragged.findIndex((each) => pageIdOf(each) === target.targetId);
        const insertIndex =
          anchorIndex === -1
            ? siblingsWithoutDragged.length
            : target.position === "before"
              ? anchorIndex
              : anchorIndex + 1;
        const plan = planSiblingReorder(siblings, dragged, insertIndex);
        siblingUpdates = plan.siblingUpdates;
        moveBody = {
          parentId: target.parentId,
          ...(target.parentId === null && dragged.folder !== target.folder && { folder: target.folder }),
          sortOrder: plan.sortOrder,
        };
      }

      setActionError(null);
      await queries.cancelQueries({ queryKey: pagesKey });
      const previous = queries.getQueriesData<WikiPageSummary[]>({ queryKey: pagesKey });

      const siblingOrderById = new Map(siblingUpdates.map((u) => [u.id, u.sortOrder]));
      queries.setQueriesData<WikiPageSummary[]>({ queryKey: pagesKey }, (old) => {
        if (old === undefined) return old;
        return old.map((each) => {
          const id = pageIdOf(each);
          if (id === draggedId) {
            return {
              ...each,
              parentId: nextParentId,
              ...(nextFolder !== undefined && { folder: nextFolder }),
              ...(moveBody.sortOrder !== undefined && { sortOrder: moveBody.sortOrder }),
            };
          }
          const updatedOrder = siblingOrderById.get(id);
          return updatedOrder !== undefined ? { ...each, sortOrder: updatedOrder } : each;
        });
      });

      if (target.kind === "page" && target.position === "inside") {
        ensureExpanded([target.targetId]);
      } else if (target.kind === "folder") {
        ensureExpanded([folderNodeId(target.path)]);
      }

      try {
        await client.api.moveWikiPage({
          workspaceId,
          pageId: dragged.slug,
          body: moveBody,
        });
        if (siblingUpdates.length > 0) {
          await Promise.allSettled(
            siblingUpdates
              .filter((u) => {
                const sibling = pagesById.get(u.id);
                return sibling !== undefined && (!sibling.locked || isAdmin);
              })
              .map((u) =>
                client.api.moveWikiPage({
                  workspaceId,
                  pageId: u.slug,
                  body: { sortOrder: u.sortOrder },
                }),
              ),
          );
        }
        await Promise.all([
          queries.invalidateQueries({ queryKey: pagesKey }),
          queries.invalidateQueries({
            queryKey: prefixKey(client, {
              method: "getWikiPage",
              args: { workspaceId, pageId: dragged.slug },
            } as KeyPrefix),
          }),
        ]);
      } catch (error) {
        for (const [key, data] of previous) queries.setQueryData(key, data);
        setActionError(error);
        void queries.invalidateQueries({ queryKey: pagesKey });
      }
    },
    [client, effectiveParentById, ensureExpanded, isAdmin, pages, pagesById, pagesKey, queries, workspaceId],
  );

  const favHeadingId = useId();
  const pagesHeadingId = useId();

  // Keep the column quiet when listWikiPages fails: the screen beside it shows the error and retry.
  if (list.isError && list.data === undefined) return null;

  return (
    <div className="wiki-side">
      {pages.length > 0 && (
        <div className="wiki-side__filter">
          <input
            type="search"
            className="wiki-side__filter-input"
            value={query}
            placeholder={t("sidebar.filter")}
            aria-label={t("sidebar.filter")}
            onChange={(event) => setQuery(event.target.value)}
          />
          {query !== "" && (
            <button
              type="button"
              className="wiki-side__filter-clear"
              aria-label={t("sidebar.clearFilter")}
              onClick={() => setQuery("")}
            >
              <Icon icon={X} size="sm" />
            </button>
          )}
        </div>
      )}

      {actionError !== null && (
        <div className="wiki-side__error" role="alert">
          <span>{describe(actionError)}</span>
          <button
            type="button"
            className="wiki-side__error-close"
            aria-label={t("sidebar.dismissError")}
            onClick={() => setActionError(null)}
          >
            <Icon icon={X} size="sm" />
          </button>
        </div>
      )}

      {list.isPending ? (
        <div className="side__quiet" aria-busy="true">
          <Skeleton />
        </div>
      ) : (
        <>
          {!filtering && quickAccess.length > 0 && (
            <section className="wiki-side__section" aria-labelledby={favHeadingId}>
              <div className="wiki-side__section-head">
                <h3 className="wiki-side__label" id={favHeadingId}>
                  {quickAccessLabel}
                </h3>
              </div>
              <ul className="wiki-side__list">
                {quickAccess.map((page) => {
                  const isCurrent = activeSlug === page.slug;
                  return (
                    <li key={pageIdOf(page)} className="wiki-side__item">
                      <div
                        className="wiki-side__row wiki-side__row--d0"
                        data-current={isCurrent || undefined}
                      >
                        <AppLink
                          className="wiki-side__link"
                          route="wikiPage"
                          params={{ workspaceId, pageId: page.slug }}
                          exact
                          current={isCurrent}
                        >
                          <span className="wiki-side__icon" aria-hidden="true">
                            {page.icon != null && page.icon !== "" ? (
                              page.icon
                            ) : (
                              <Icon icon={page.favorited ? Star : Pin} size="sm" />
                            )}
                          </span>
                          <span className="wiki-side__title">{page.title}</span>
                        </AppLink>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}

          <section className="wiki-side__section" aria-labelledby={pagesHeadingId}>
            <div className="wiki-side__section-head">
              <h3 className="wiki-side__label" id={pagesHeadingId}>
                {t("sidebar.pages")}
              </h3>
              {canWrite && (
                <button
                  type="button"
                  className="wiki-side__icon-btn"
                  aria-label={t("sidebar.newPage")}
                  disabled={creating}
                  onClick={() => void createPage()}
                >
                  <Icon icon={Plus} size="sm" />
                </button>
              )}
            </div>

            {filtering && visibleTree.length === 0 ? (
              <p className="side__quiet">{t("sidebar.noMatches")}</p>
            ) : (
              <DragDropProvider
                sensors={SENSORS}
                plugins={PLUGINS}
                onDragStart={({ operation }) => {
                  if (typeof operation.source?.id !== "string") return;
                  setDraggingId(operation.source.id);
                  updateDropTarget(null);
                }}
                onDragMove={({ operation, to }) => {
                  if (typeof operation.source?.id !== "string") return;
                  const targetId = typeof operation.target?.id === "string" ? operation.target.id : undefined;
                  updateDropTarget(
                    resolveDropAt(operation.source.id, to ?? operation.position.current, targetId),
                  );
                }}
                onDragOver={({ operation }) => {
                  if (typeof operation.source?.id !== "string") return;
                  const targetId = typeof operation.target?.id === "string" ? operation.target.id : undefined;
                  updateDropTarget(resolveDropAt(operation.source.id, operation.position.current, targetId));
                }}
                onDragEnd={({ operation, canceled }) => {
                  const sourceId = typeof operation.source?.id === "string" ? operation.source.id : null;
                  const targetId = typeof operation.target?.id === "string" ? operation.target.id : undefined;
                  const resolved =
                    canceled || sourceId === null
                      ? null
                      : (resolveDropAt(sourceId, operation.position.current, targetId) ??
                        dropTargetRef.current);
                  setDraggingId(null);
                  updateDropTarget(null);
                  if (sourceId !== null && resolved !== null) {
                    void commitDrop(sourceId, resolved);
                  }
                }}
              >
                {draggingId !== null && <RootDropZone active={dropTarget?.kind === "root"} />}
                <ul className="wiki-side__list">
                  {visibleTree.map((node) => (
                    <TreeNodeItem
                      key={node.id}
                      node={node}
                      depth={0}
                      workspaceId={workspaceId}
                      activeSlug={activeSlug}
                      expanded={expanded}
                      forceExpanded={filtering}
                      canWrite={canWrite}
                      isAdmin={isAdmin}
                      creating={creating}
                      draggingId={draggingId}
                      dropTarget={dropTarget}
                      onToggle={toggleExpand}
                      onCreateSubpage={(parent) => void createPage({ parent })}
                      onCreateInFolder={(folder) => void createPage({ folder })}
                    />
                  ))}
                </ul>
              </DragDropProvider>
            )}
          </section>
        </>
      )}
    </div>
  );
}

function RootDropZone({ active }: { active: boolean }) {
  const t = useMessages("wiki");
  const { ref } = useDroppable({ id: ROOT_DROP_ID });
  return (
    <section
      ref={ref}
      className="wiki-side__root-drop"
      data-wiki-drop="root"
      data-active={active || undefined}
      aria-label={t("sidebar.dropRoot")}
    >
      {t("sidebar.dropRoot")}
    </section>
  );
}

type TreeNodeItemProps = {
  node: PageTreeNode<WikiPageSummary>;
  depth: number;
  workspaceId: string;
  activeSlug: string | undefined;
  expanded: ReadonlySet<string>;
  forceExpanded: boolean;
  canWrite: boolean;
  isAdmin: boolean;
  creating: boolean;
  draggingId: string | null;
  dropTarget: DropTarget | null;
  onToggle: (nodeId: string) => void;
  onCreateSubpage: (parent: WikiPageSummary) => void;
  onCreateInFolder: (folder: string) => void;
};

const TreeNodeItem = memo(function TreeNodeItem(props: TreeNodeItemProps) {
  if (props.node.kind === "folder") {
    return <FolderNodeRow {...props} node={props.node} />;
  }
  return <PageNodeRow {...props} node={props.node} />;
});

function FolderNodeRow({
  node,
  depth,
  workspaceId,
  activeSlug,
  expanded,
  forceExpanded,
  canWrite,
  isAdmin,
  creating,
  draggingId,
  dropTarget,
  onToggle,
  onCreateSubpage,
  onCreateInFolder,
}: Omit<TreeNodeItemProps, "node"> & { node: PageTreeFolderNode<WikiPageSummary> }) {
  const t = useMessages("wiki");
  const isOpen = forceExpanded || expanded.has(node.id);
  const { ref } = useDroppable({ id: node.id, disabled: !canWrite });
  const isDropInside = dropTarget?.kind === "folder" && dropTarget.path === node.path;

  return (
    <li className="wiki-side__item">
      <div
        ref={ref}
        className={`wiki-side__row wiki-side__row--d${Math.min(depth, MAX_DEPTH)}`}
        data-wiki-drop="folder"
        data-wiki-folder={node.path}
        data-drop-position={isDropInside ? "inside" : undefined}
      >
        <button
          type="button"
          className="wiki-side__toggle"
          aria-expanded={isOpen}
          aria-label={
            isOpen ? t("sidebar.collapse", { title: node.name }) : t("sidebar.expand", { title: node.name })
          }
          onClick={() => onToggle(node.id)}
        >
          <Icon icon={isOpen ? ChevronDown : ChevronRight} size="sm" />
        </button>
        <button type="button" className="wiki-side__folder-btn" onClick={() => onToggle(node.id)}>
          <span className="wiki-side__icon" aria-hidden="true">
            <Icon icon={Folder} size="sm" />
          </span>
          <span className="wiki-side__title">{node.name}</span>
        </button>
        {canWrite && (
          <span className="wiki-side__actions">
            <button
              type="button"
              className="wiki-side__icon-btn"
              aria-label={t("sidebar.newInFolder", { folder: node.name })}
              disabled={creating}
              onClick={() => onCreateInFolder(node.path)}
            >
              <Icon icon={Plus} size="sm" />
            </button>
          </span>
        )}
      </div>
      {isOpen && node.children.length > 0 && (
        <ul className="wiki-side__list">
          {node.children.map((child) => (
            <TreeNodeItem
              key={child.id}
              node={child}
              depth={depth + 1}
              workspaceId={workspaceId}
              activeSlug={activeSlug}
              expanded={expanded}
              forceExpanded={forceExpanded}
              canWrite={canWrite}
              isAdmin={isAdmin}
              creating={creating}
              draggingId={draggingId}
              dropTarget={dropTarget}
              onToggle={onToggle}
              onCreateSubpage={onCreateSubpage}
              onCreateInFolder={onCreateInFolder}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

function PageNodeRow({
  node,
  depth,
  workspaceId,
  activeSlug,
  expanded,
  forceExpanded,
  canWrite,
  isAdmin,
  creating,
  draggingId,
  dropTarget,
  onToggle,
  onCreateSubpage,
  onCreateInFolder,
}: Omit<TreeNodeItemProps, "node"> & { node: PageTreePageNode<WikiPageSummary> }) {
  const t = useMessages("wiki");
  const { page } = node;
  const hasChildren = node.children.length > 0;
  const isOpen = forceExpanded || expanded.has(node.id);
  const isCurrent = activeSlug === page.slug;
  const canMutateRow = canWrite && (!page.locked || isAdmin);

  const {
    ref: dragRef,
    handleRef,
    isDragging,
  } = useDraggable({
    id: node.id,
    disabled: !canMutateRow,
  });
  const { ref: dropRef } = useDroppable({
    id: `page:${node.id}`,
    disabled: !canWrite,
  });

  const rowRef = useCallback(
    (element: HTMLDivElement | null) => {
      dragRef(element);
      dropRef(element);
    },
    [dragRef, dropRef],
  );

  const dropPosition =
    dropTarget?.kind === "page" && dropTarget.targetId === node.id ? dropTarget.position : undefined;

  return (
    <li className="wiki-side__item">
      <div
        ref={rowRef}
        className={`wiki-side__row wiki-side__row--d${Math.min(depth, MAX_DEPTH)}`}
        data-wiki-drop="page"
        data-wiki-page-id={node.id}
        data-wiki-slug={page.slug}
        data-current={isCurrent || undefined}
        data-dragging={isDragging || draggingId === node.id || undefined}
        data-drop-position={dropPosition}
      >
        {hasChildren ? (
          <button
            type="button"
            className="wiki-side__toggle"
            aria-expanded={isOpen}
            aria-label={
              isOpen
                ? t("sidebar.collapse", { title: page.title })
                : t("sidebar.expand", { title: page.title })
            }
            onClick={() => onToggle(node.id)}
          >
            <Icon icon={isOpen ? ChevronDown : ChevronRight} size="sm" />
          </button>
        ) : (
          <span className="wiki-side__spacer" aria-hidden="true" />
        )}

        <AppLink
          className="wiki-side__link"
          route="wikiPage"
          params={{ workspaceId, pageId: page.slug }}
          exact
          current={isCurrent}
        >
          <span className="wiki-side__icon" aria-hidden="true">
            {page.icon != null && page.icon !== "" ? page.icon : <Icon icon={FileText} size="sm" />}
          </span>
          <span className="wiki-side__title">{page.title}</span>
          {page.locked && (
            <span className="wiki-side__lock" aria-hidden="true">
              <Icon icon={Lock} size="sm" />
            </span>
          )}
        </AppLink>

        {canMutateRow && (
          <span className="wiki-side__actions">
            <button
              type="button"
              ref={handleRef}
              className="wiki-side__icon-btn wiki-side__grip"
              aria-label={t("sidebar.drag", { title: page.title })}
            >
              <Icon icon={GripVertical} size="sm" />
            </button>
            <button
              type="button"
              className="wiki-side__icon-btn"
              aria-label={t("sidebar.newSubpage", { title: page.title })}
              disabled={creating}
              onClick={() => onCreateSubpage(page)}
            >
              <Icon icon={Plus} size="sm" />
            </button>
          </span>
        )}
      </div>

      {hasChildren && isOpen && (
        <ul className="wiki-side__list">
          {node.children.map((child) => (
            <TreeNodeItem
              key={child.id}
              node={child}
              depth={depth + 1}
              workspaceId={workspaceId}
              activeSlug={activeSlug}
              expanded={expanded}
              forceExpanded={forceExpanded}
              canWrite={canWrite}
              isAdmin={isAdmin}
              creating={creating}
              draggingId={draggingId}
              dropTarget={dropTarget}
              onToggle={onToggle}
              onCreateSubpage={onCreateSubpage}
              onCreateInFolder={onCreateInFolder}
            />
          ))}
        </ul>
      )}
    </li>
  );
}
