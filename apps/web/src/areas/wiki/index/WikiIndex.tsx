// The wiki's index: the pages changed lately, then every page in one tree, a row per page with who
// owns it and when it changed, folders by indentation. Above them the search on the server (title,
// body and tags), a filter by tag, the "more" menu and the one primary action, a new page
// (`?new=Title` opens the form filled in, which is where a [[link]] with no page sends). The menu
// imports notes or a vault, exports the wiki, opens the whiteboards, opens the trash as a sub-view of
// this screen (`?view=trash`) and the Git sync as a dialog over it (`?view=git`). There is no wiki event: the tree is
// asked again on open and about once a minute.
import { useApiQuery } from "@vanr/client/react";
import { can, type WikiPageSummary } from "@vanr/contract";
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
import { type ReactNode, useDeferredValue, useRef, useState } from "react";
import { z } from "zod";
import { AppLink, useGo, useRouteParams, useSearch } from "../../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle, useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { useRelativeTime } from "../../../i18n/relative-time.tsx";
import { FOLDER_MAX, REFRESH_MS, SEARCH_MAX, TITLE_MAX, useActorName, useRole } from "../shared.tsx";
import { WhiteboardDialog } from "../whiteboard/WhiteboardDialog.tsx";
import { CreatePageDialog } from "./CreatePage.tsx";
import { GitSyncDialog } from "./GitSync.tsx";
import { TrashView } from "./Trash.tsx";
import { useWikiTransfer } from "./transfer.ts";
import { treeLines } from "./tree.ts";

const RECENT = 5;
/** Deeper folders stop moving right: the indentation has as many steps as the stylesheet. */
const DEPTH_MAX = 6;
const ALL_TAGS = "*";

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
  return (page) => {
    const sector =
      page.sectorId == null ? undefined : sectors.data?.find((each) => each.id === page.sectorId);
    return sector?.name ?? name(page.updatedBy);
  };
}

/** What sets a page apart, as small quiet marks after its title. */
function Marks({ page }: { page: WikiPageSummary }) {
  const t = useMessages("wiki");
  const marks = [
    page.docStatus === "official" && { icon: BadgeCheck, label: t("index.official") },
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

function PageRow({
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
  // The form opens from the button, or from the address a [[link]] with no page sends to (`?new=`).
  const [formOpen, setFormOpen] = useState(false);
  const creating = address.new ?? (formOpen ? "" : undefined);
  const setCreating = (title: string | undefined) => {
    setFormOpen(title !== undefined);
    if (title === undefined && address.new !== undefined) void go("wiki", { workspaceId }, { search: {} });
  };
  const open = (view: "trash" | "git") => void go("wiki", { workspaceId }, { search: { view } });

  const pages = tree.data ?? [];
  const filtering = needle !== "" || tag !== null;
  const base = needle === "" ? pages : (found.data ?? []);
  const shown = base.filter((page) => tag === null || page.tags.includes(tag));
  const tags = [...new Set(pages.flatMap((page) => page.tags))].sort((a, b) => a.localeCompare(b));
  // The recent pages are worth a group only when the full list below does not already show them all.
  const recent =
    pages.length > RECENT
      ? [...pages].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, RECENT)
      : [];
  const toggle = (path: string) =>
    setClosed((before) => {
      const after = new Set(before);
      if (!after.delete(path)) after.add(path);
      return after;
    });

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
      <Button variant="primary" icon={<Icon icon={Plus} />} onClick={() => setCreating("")}>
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
          <Button variant="primary" onClick={() => setCreating("")}>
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
    const lines = treeLines(shown, closed);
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
          <nav aria-label={t("index.tree")}>
            <Group label={t("index.all")} list>
              {lines.map((line) =>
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
                    onClick={() => toggle(line.path)}
                  />
                ),
              )}
            </Group>
          </nav>
        )}
      </>
    );
  }

  return (
    <Screen className="wiki-index">
      <h1 className="vr-visually-hidden">{t("index.title")}</h1>
      {bar}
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
      {creating !== undefined && (
        <CreatePageDialog
          workspaceId={workspaceId}
          initial={creating}
          onClose={() => setCreating(undefined)}
          onCreated={(slug) => void go("wikiPage", { workspaceId, pageId: slug })}
        />
      )}
      {whiteboardOpen && (
        <WhiteboardDialog workspaceId={workspaceId} onClose={() => setWhiteboardOpen(false)} />
      )}
    </Screen>
  );
}
