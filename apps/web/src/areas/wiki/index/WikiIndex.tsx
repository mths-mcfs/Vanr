// The wiki's index: the pages changed lately, then every page in one tree, a row per page with who
// owns it and when it changed, folders by indentation. Above them the search on the server (title,
// body and tags), a filter by tag, the "more" menu and the one primary action, a new page
// (clicking creates a blank page immediately and opens it full-screen in edit mode; `?new=Path`
// does the same with the link's folder and title). The menu
// imports notes or a vault, exports the wiki, opens the whiteboards, opens the trash as a sub-view of
// this screen (`?view=trash`) and the Git sync as a dialog over it (`?view=git`). There is no wiki event: the tree is
// asked again on open and about once a minute.
import { useQueryClient } from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import { type KeyPrefix, prefixKey, useApiMutation, useApiQuery, useVanrClient } from "@vanr/client/react";
import { can, type WikiPageSummary } from "@vanr/contract";
import { stripMd } from "@vanr/engine/wiki/links";
import {
  Button,
  Callout,
  EmptyState,
  Group,
  Icon,
  Input,
  Menu,
  MenuContent,
  MenuItem,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
  Row,
  Screen,
  Spinner,
} from "@vanr/ui";
import {
  ArrowLeft,
  BadgeCheck,
  ChevronDown,
  ChevronRight,
  Clock,
  Download,
  EyeOff,
  Folder,
  GitBranch,
  Lock,
  MoreHorizontal,
  PenTool,
  Pin,
  Plus,
  Trash2,
  Upload,
} from "lucide-react";
import {
  memo,
  type ReactNode,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { z } from "zod";
import { AppLink, useGo, useRouteParams, useSearch } from "../../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle, useErrorMessage } from "../../../app/screens.tsx";
import { collator } from "../../../i18n/format.ts";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { useRelativeTime } from "../../../i18n/relative-time.tsx";
import {
  FOLDER_MAX,
  linkResolver,
  markNewlyCreated,
  REFRESH_MS,
  SEARCH_MAX,
  splitPath,
  TITLE_MAX,
  useActorName,
  useRole,
} from "../shared.tsx";
import { WhiteboardDialog } from "../whiteboard/WhiteboardDialog.tsx";
import { GitSyncDialog } from "./GitSync.tsx";
import { TrashView } from "./Trash.tsx";
import { useWikiTransfer } from "./transfer.ts";
import { type TreeLine, treeLines } from "./tree.ts";

const RECENT = 5;
/** Deeper folders stop moving right: the indentation has as many steps as the stylesheet. */
const DEPTH_MAX = 6;
const ALL_TAGS = "*";
/** Row heights matching `.vr-row` (3.5rem) and `.vr-row.wiki-tree__folder` (3.125rem). */
const PAGE_ROW_HEIGHT = 56;
const FOLDER_ROW_HEIGHT = 50;
const OVERSCAN = 8;
const EMPTY_PAGES: readonly WikiPageSummary[] = [];

/** In-flight `?new=` page creations keyed by workspace + normalized target, deduplicated across unmounts. */
const pendingNewTargets = new Map<string, Promise<{ slug: string }>>();

/** What scrolls the wiki index: the workspace content pane. */
const scroller = () => document.getElementById("content");

const IndexAddress = z.object({
  /** A [[link]] path: a folder, a slash and a title, each as long as the server takes. */
  new: z
    .string()
    .max(FOLDER_MAX + 1 + TITLE_MAX)
    .optional(),
  /** A sub-view of the index, opened from the "more" menu. */
  view: z.enum(["trash", "git"]).optional(),
});
type IndexAddress = z.infer<typeof IndexAddress>;
const EMPTY: IndexAddress = {};

export function WikiIndexScreen() {
  const { workspaceId } = useRouteParams("wiki");
  return <WikiIndex key={workspaceId} workspaceId={workspaceId} />;
}

/** Who a page belongs to: its sector, or, for a page of the whole workspace, who last wrote it. */
function useOwner(workspaceId: string): (page: WikiPageSummary) => string {
  const name = useActorName(workspaceId);
  const sectors = useApiQuery("listSectors", { workspaceId, query: {} });
  const sectorNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const sector of sectors.data ?? []) map.set(sector.id, sector.name);
    return map;
  }, [sectors.data]);
  return useCallback(
    (page: WikiPageSummary) =>
      (page.sectorId == null ? undefined : sectorNames.get(page.sectorId)) ?? name(page.updatedBy),
    [sectorNames, name],
  );
}

/** What sets a page apart, as small quiet marks after its title. */
function Marks({ page }: { page: WikiPageSummary }) {
  const t = useMessages("wiki");
  const marks = [
    page.docStatus === "official" && { icon: BadgeCheck, label: t("index.official") },
    page.docStatus !== "official" &&
      page.officialVersion != null && {
        icon: Clock,
        label: t("index.inReview", { version: page.officialVersion }),
      },
    page.pinned && { icon: Pin, label: t("page.pinned") },
    page.locked && { icon: Lock, label: t("page.locked") },
    page.restricted && { icon: EyeOff, label: t("access.restricted") },
  ].filter((mark) => mark !== false);
  if (marks.length === 0) return null;
  return (
    <span className="wiki-index__marks">
      {marks.map((mark) => (
        <Icon key={mark.label} icon={mark.icon} size="sm" label={mark.label} />
      ))}
    </span>
  );
}

const PageRow = memo(function PageRow({
  workspaceId,
  page,
  owner,
  depth,
}: {
  workspaceId: string;
  page: WikiPageSummary;
  owner: string;
  depth?: number;
}) {
  const when = useRelativeTime();
  return (
    <Row
      title={
        <>
          {page.title}
          <Marks page={page} />
        </>
      }
      detail={owner}
      value={<time dateTime={page.updatedAt}>{when(page.updatedAt)}</time>}
      trailing={null}
      className={depth === undefined ? undefined : `wiki-tree--d${Math.min(depth, DEPTH_MAX)}`}
      link={<AppLink route="wikiPage" params={{ workspaceId, pageId: page.slug }} />}
    />
  );
});

/**
 * The flattened folder/page tree, virtualized over the workspace scroller. When the scroller has no
 * measurable height (e.g. Happy DOM tests), every visible folder and page row mounts unchanged.
 */
function WikiTree({
  workspaceId,
  lines,
  owner,
  onToggle,
}: {
  workspaceId: string;
  lines: readonly TreeLine<WikiPageSummary>[];
  owner: (page: WikiPageSummary) => string;
  onToggle: (path: string) => void;
}) {
  const t = useMessages("wiki");
  const navRef = useRef<HTMLElement>(null);
  const [virtual, setVirtual] = useState(() => (scroller()?.clientHeight ?? 0) > 0);
  const [margin, setMargin] = useState(0);

  const initialBox = scroller();
  const virtualizer = useVirtualizer({
    enabled: virtual,
    count: lines.length,
    getScrollElement: scroller,
    getItemKey: (index) => {
      const line = lines[index];
      return line === undefined ? index : line.kind === "page" ? line.page.slug : `/${line.path}`;
    },
    estimateSize: (index) => (lines[index]?.kind === "folder" ? FOLDER_ROW_HEIGHT : PAGE_ROW_HEIGHT),
    overscan: OVERSCAN,
    scrollMargin: margin,
    initialRect:
      initialBox !== null && initialBox.clientHeight > 0
        ? { width: initialBox.clientWidth, height: initialBox.clientHeight }
        : undefined,
  });

  useLayoutEffect(() => {
    const box = scroller();
    const measurable = (box?.clientHeight ?? 0) > 0;
    if (measurable !== virtual) {
      setVirtual(measurable);
      return;
    }
    const list = navRef.current?.querySelector<HTMLElement>(".vr-group") ?? navRef.current;
    if (!measurable || box === null || list === null) return;
    const next = list.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
    if (Math.abs(next - margin) >= 1) setMargin(next);
  });

  const renderLine = (line: TreeLine<WikiPageSummary>) =>
    line.kind === "page" ? (
      <PageRow
        key={line.page.slug}
        workspaceId={workspaceId}
        page={line.page}
        owner={owner(line.page)}
        depth={line.depth}
      />
    ) : (
      <Row
        key={`/${line.path}`}
        className={`wiki-tree__folder wiki-tree--d${Math.min(line.depth, DEPTH_MAX)}`}
        leading={<Icon icon={Folder} />}
        title={line.name}
        trailing={
          <Icon
            icon={line.open ? ChevronDown : ChevronRight}
            label={line.open ? t("index.folderOpen") : t("index.folderClosed")}
          />
        }
        onClick={() => onToggle(line.path)}
      />
    );

  let children: ReactNode;
  if (!virtual) {
    children = lines.map(renderLine);
  } else {
    const items = virtualizer.getVirtualItems();
    const first = items[0];
    const last = items[items.length - 1];
    const scrollMargin = virtualizer.options.scrollMargin;
    const totalSize = virtualizer.getTotalSize();
    const topPad = first !== undefined ? Math.max(0, first.start - scrollMargin) : totalSize;
    const bottomPad = last !== undefined ? Math.max(0, totalSize - (last.end - scrollMargin)) : 0;
    children = (
      <>
        {topPad > 0 && (
          <li key="__top" aria-hidden="true" style={{ height: topPad, pointerEvents: "none" }} />
        )}
        {items.map((item) => {
          const line = lines[item.index];
          return line === undefined ? null : renderLine(line);
        })}
        {bottomPad > 0 && (
          <li key="__bottom" aria-hidden="true" style={{ height: bottomPad, pointerEvents: "none" }} />
        )}
      </>
    );
  }

  return (
    <nav ref={navRef} aria-label={t("index.tree")}>
      <Group label={t("index.all")} list>
        {children}
      </Group>
    </nav>
  );
}

function WikiIndex({ workspaceId }: { workspaceId: string }) {
  const t = useMessages("wiki");
  const address = useSearch(IndexAddress, EMPTY);
  const go = useGo();
  const { role } = useRole(workspaceId);
  const admin = can(role, "configure");
  const view = address.view === "git" && !admin ? undefined : address.view;
  const back = (
    <div className="wiki-index__bar">
      <Button
        variant="quiet"
        icon={<Icon icon={ArrowLeft} />}
        onClick={() => void go("wiki", { workspaceId }, { search: {} })}
      >
        {t("index.title")}
      </Button>
    </div>
  );
  if (view === "trash")
    return (
      <Screen className="wiki-index">
        <h1 className="vr-visually-hidden">{t("trash.title")}</h1>
        {back}
        <TrashView workspaceId={workspaceId} />
      </Screen>
    );
  return (
    <>
      <PageList workspaceId={workspaceId} address={address} admin={admin} />
      {view === "git" && (
        <GitSyncDialog
          workspaceId={workspaceId}
          onClose={() => void go("wiki", { workspaceId }, { search: {} })}
        />
      )}
    </>
  );
}

function PageList({
  workspaceId,
  address,
  admin,
}: {
  workspaceId: string;
  address: IndexAddress;
  admin: boolean;
}) {
  const t = useMessages("wiki");
  const common = useMessages("common");
  const { locale } = useLocale();
  const go = useGo();
  const owner = useOwner(workspaceId);
  const describe = useErrorMessage("wiki");
  const tree = useApiQuery(
    "listWikiPages",
    { workspaceId },
    { refetchInterval: REFRESH_MS, refetchOnMount: "always" },
  );
  const [query, setQuery] = useState("");
  const [tag, setTag] = useState<string | null>(null);
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
  const [whiteboardOpen, setWhiteboardOpen] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const transfer = useWikiTransfer(workspaceId);
  useDocumentTitle(t("index.title"));

  const needle = useDeferredValue(query.trim());
  const found = useApiQuery(
    "getWikiSearch",
    { workspaceId, query: { q: needle } },
    { enabled: needle !== "", placeholderData: (previous) => previous },
  );
  const [createError, setCreateError] = useState<unknown>(null);
  const creatingRef = useRef(false);
  const attemptedNew = useRef<string | null>(null);
  const retryTargetRef = useRef<string | undefined>(undefined);
  const client = useVanrClient();
  const queries = useQueryClient();
  const createPage = useApiMutation("createWikiPage", {
    invalidates: () => [{ method: "listWikiPages", args: { workspaceId } }],
  });
  const createMutate = createPage.mutate;
  const createNow = useCallback(() => {
    if (creatingRef.current) return;
    creatingRef.current = true;
    retryTargetRef.current = undefined;
    setCreateError(null);
    createMutate(
      { workspaceId, body: {} },
      {
        onSuccess: (page) => {
          markNewlyCreated(workspaceId, page.slug);
          void go("wikiPage", { workspaceId, pageId: page.slug }, { search: { mode: "edit" } });
        },
        onError: (error) => {
          setCreateError(error);
        },
        onSettled: () => {
          creatingRef.current = false;
        },
      },
    );
  }, [createMutate, go, workspaceId]);
  const createForTarget = useCallback(
    (initial: string) => {
      const normalized = stripMd(initial);
      const targetKey = `${workspaceId}\0${normalized.toLowerCase()}`;
      setCreateError(null);
      retryTargetRef.current = initial;
      const existing = pendingNewTargets.get(targetKey);
      const promise =
        existing ??
        (() => {
          const start = splitPath(normalized);
          const created = client.api
            .createWikiPage({
              workspaceId,
              body: {
                ...(start.title !== "" && { title: start.title }),
                ...(start.folder !== "" && { folder: start.folder }),
              },
            })
            .then(async (page) => {
              await queries.invalidateQueries({
                queryKey: prefixKey(client, { method: "listWikiPages", args: { workspaceId } } as KeyPrefix),
              });
              return page;
            });
          pendingNewTargets.set(targetKey, created);
          const clear = () => {
            if (pendingNewTargets.get(targetKey) === created) pendingNewTargets.delete(targetKey);
          };
          void created.then(clear, clear);
          return created;
        })();
      void promise.then(
        (page) => {
          retryTargetRef.current = undefined;
          markNewlyCreated(workspaceId, page.slug);
          void go(
            "wikiPage",
            { workspaceId, pageId: page.slug },
            { search: { mode: "edit" }, replace: true },
          );
        },
        (error) => {
          setCreateError(error);
        },
      );
    },
    [client, go, queries, workspaceId],
  );
  useEffect(() => {
    if (address.new === undefined) {
      attemptedNew.current = null;
      return;
    }
    const rawTarget = address.new;
    const normalized = stripMd(rawTarget);
    const targetKey = `${workspaceId}\0${normalized.toLowerCase()}`;
    if (pendingNewTargets.has(targetKey)) {
      if (attemptedNew.current === rawTarget) return;
      attemptedNew.current = rawTarget;
      void go("wiki", { workspaceId }, { search: {}, replace: true });
      createForTarget(rawTarget);
      return;
    }
    if (tree.isPending || tree.isFetching || tree.isError) return;
    if (attemptedNew.current === rawTarget) return;
    attemptedNew.current = rawTarget;
    if (normalized !== "") {
      const existingSlug = linkResolver(tree.data ?? EMPTY_PAGES)(normalized);
      if (existingSlug !== null) {
        void go("wikiPage", { workspaceId, pageId: existingSlug }, { replace: true });
        return;
      }
    }
    void go("wiki", { workspaceId }, { search: {}, replace: true });
    createForTarget(rawTarget);
  }, [
    address.new,
    createForTarget,
    go,
    tree.data,
    tree.isError,
    tree.isFetching,
    tree.isPending,
    workspaceId,
  ]);
  const open = (view: "trash" | "git") => void go("wiki", { workspaceId }, { search: { view } });

  const pages = tree.data ?? EMPTY_PAGES;
  const filtering = needle !== "" || tag !== null;
  const base = needle === "" ? pages : (found.data ?? EMPTY_PAGES);
  const shown = useMemo(
    () => (tag === null ? base : base.filter((page) => page.tags.includes(tag))),
    [base, tag],
  );
  const tags = useMemo(() => {
    const set = new Set<string>();
    for (const page of pages) {
      for (const item of page.tags) set.add(item);
    }
    return [...set].sort(collator(locale).compare);
  }, [pages, locale]);
  // The recent pages are worth a group only when the full list below does not already show them all.
  const recent = useMemo(() => {
    if (pages.length <= RECENT) return EMPTY_PAGES;
    const cmp = collator(locale);
    const top: WikiPageSummary[] = [];
    for (const page of pages) {
      const tail = top[RECENT - 1];
      if (tail !== undefined && cmp.compare(page.updatedAt, tail.updatedAt) <= 0) continue;
      let at = top.length;
      while (at > 0) {
        const prev = top[at - 1];
        if (prev === undefined || cmp.compare(page.updatedAt, prev.updatedAt) <= 0) break;
        at -= 1;
      }
      top.splice(at, 0, page);
      if (top.length > RECENT) top.length = RECENT;
    }
    return top;
  }, [pages, locale]);
  const lines = useMemo(() => treeLines(shown, closed), [shown, closed]);
  const toggle = useCallback(
    (path: string) =>
      setClosed((before) => {
        const after = new Set(before);
        if (!after.delete(path)) after.add(path);
        return after;
      }),
    [],
  );

  const bar = (
    <div className="wiki-index__bar">
      {pages.length > 0 && (
        <>
          <Input
            type="search"
            className="wiki-index__search"
            value={query}
            maxLength={SEARCH_MAX}
            placeholder={t("index.search")}
            aria-label={t("index.search")}
            onChange={(event) => setQuery(event.target.value)}
          />
          {tags.length > 0 && (
            <Menu>
              <MenuTrigger asChild>
                <Button variant="quiet">{tag === null ? t("index.allTags") : `#${tag}`}</Button>
              </MenuTrigger>
              <MenuContent align="end">
                <MenuRadioGroup
                  value={tag ?? ALL_TAGS}
                  onValueChange={(value) => setTag(value === ALL_TAGS ? null : value)}
                >
                  <MenuRadioItem value={ALL_TAGS}>{t("index.allTags")}</MenuRadioItem>
                  {tags.map((name) => (
                    <MenuRadioItem key={name} value={name}>
                      #{name}
                    </MenuRadioItem>
                  ))}
                </MenuRadioGroup>
              </MenuContent>
            </Menu>
          )}
        </>
      )}
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        accept=".md,.zip,text/markdown,application/zip"
        aria-label={t("import.action")}
        data-testid="wiki-import"
        onChange={(event) => {
          const files = [...(event.target.files ?? [])];
          event.target.value = "";
          if (files.length > 0) void transfer.importFiles(files);
        }}
      />
      <Menu>
        <MenuTrigger asChild>
          <Button
            variant="ghost"
            icon={transfer.importing ? <Spinner /> : <Icon icon={MoreHorizontal} />}
            aria-label={t("index.more")}
            className="wiki-index__more"
          />
        </MenuTrigger>
        <MenuContent align="end">
          <MenuItem
            icon={<Icon icon={Upload} />}
            disabled={transfer.importing}
            onSelect={() => picker.current?.click()}
          >
            {t("import.action")}
          </MenuItem>
          <MenuItem icon={<Icon icon={Download} />} onSelect={() => void transfer.exportWiki()}>
            {t("export.action")}
          </MenuItem>
          <MenuItem icon={<Icon icon={PenTool} />} onSelect={() => setWhiteboardOpen(true)}>
            {t("whiteboard.open")}
          </MenuItem>
          {admin && (
            <MenuItem icon={<Icon icon={GitBranch} />} onSelect={() => open("git")}>
              {t("git.open")}
            </MenuItem>
          )}
          <MenuItem icon={<Icon icon={Trash2} />} onSelect={() => open("trash")}>
            {t("trash.open")}
          </MenuItem>
        </MenuContent>
      </Menu>
      <Button
        variant="primary"
        icon={<Icon icon={Plus} />}
        loading={createPage.isPending}
        disabled={createPage.isPending}
        onClick={() => createNow()}
      >
        {t("create.action")}
      </Button>
    </div>
  );

  let body: ReactNode;
  if (tree.isPending) body = <ScreenLoading />;
  else if (tree.isError && tree.data === undefined)
    body = (
      <ScreenError
        title={t("index.failed")}
        error={tree.error}
        onRetry={() => void tree.refetch()}
        namespace="wiki"
      />
    );
  else if (pages.length === 0)
    body = (
      <EmptyState
        title={t("index.empty.title")}
        description={t("index.empty.body")}
        action={
          <Button
            variant="primary"
            loading={createPage.isPending}
            disabled={createPage.isPending}
            onClick={() => createNow()}
          >
            {t("create.first")}
          </Button>
        }
      />
    );
  else {
    let status: ReactNode = null;
    if (needle !== "" && found.isError && found.data === undefined)
      status = (
        <Callout
          tone="danger"
          role="alert"
          title={t("index.searchFailed")}
          actions={
            <Button size="sm" variant="quiet" onClick={() => void found.refetch()}>
              {common("action.retry")}
            </Button>
          }
        >
          {describe(found.error)}
        </Callout>
      );
    else if (needle !== "" && found.isFetching)
      status = (
        <p className="wiki-index__note" role="status">
          <Spinner /> {t("index.searching")}
        </p>
      );
    else if (shown.length === 0)
      status = (
        <p className="wiki-index__note" role="status">
          {t("index.noResults")}
        </p>
      );
    body = (
      <>
        {!filtering && recent.length > 0 && (
          <Group label={t("index.recent")} list>
            {recent.map((page) => (
              <PageRow key={page.slug} workspaceId={workspaceId} page={page} owner={owner(page)} />
            ))}
          </Group>
        )}
        {status}
        {lines.length > 0 && (
          <WikiTree workspaceId={workspaceId} lines={lines} owner={owner} onToggle={toggle} />
        )}
      </>
    );
  }

  return (
    <Screen className="wiki-index">
      <h1 className="vr-visually-hidden">{t("index.title")}</h1>
      {bar}
      {address.new !== undefined && tree.isError && tree.data !== undefined && (
        <Callout
          tone="danger"
          role="alert"
          title={t("index.failed")}
          actions={
            <Button size="sm" variant="quiet" onClick={() => void tree.refetch()}>
              {common("action.retry")}
            </Button>
          }
        >
          {describe(tree.error)}
        </Callout>
      )}
      {createError !== null && (
        <Callout
          tone="danger"
          role="alert"
          title={t("create.failed")}
          actions={
            <Button
              size="sm"
              variant="quiet"
              onClick={() => {
                if (retryTargetRef.current !== undefined) createForTarget(retryTargetRef.current);
                else createNow();
              }}
            >
              {common("action.retry")}
            </Button>
          }
        >
          {describe(createError)}
        </Callout>
      )}
      {transfer.notice !== null && (
        <Callout
          tone={transfer.notice.tone}
          role={transfer.notice.tone === "danger" ? "alert" : "status"}
          title={transfer.notice.title}
        >
          {transfer.notice.detail}
        </Callout>
      )}
      {body}
      {whiteboardOpen && (
        <WhiteboardDialog workspaceId={workspaceId} onClose={() => setWhiteboardOpen(false)} />
      )}
    </Screen>
  );
}
