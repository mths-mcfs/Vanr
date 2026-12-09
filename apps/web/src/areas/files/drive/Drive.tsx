// The Drive: every file of the workspace, uploaded or written in the app, as one group of rows (or as
// thumbnails), with a search by name, filters by kind and by who made it, the files whose text matches,
// the upload queue and the trash. Files of a channel only announce themselves to the channel's
// subscribers, so the list is also asked again on open and once a minute.
import { useApiQuery } from "@vanr/client/react";
import type { File as DriveFile, FileKind } from "@vanr/contract";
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
  MenuLabel,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
  Row,
  Screen,
} from "@vanr/ui";
import { FilePlus, LayoutGrid, ListFilter, MoreHorizontal, Trash2, Upload } from "lucide-react";
import {
  type DragEvent,
  type ReactNode,
  useCallback,
  useDeferredValue,
  useEffect,
  useRef,
  useState,
} from "react";
import { z } from "zod";
import { useRuntime } from "../../../app/context.tsx";
import { useGo, useRouteParams, useSearch } from "../../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle, useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { readStored, STORAGE_KEYS, writeStored } from "../../../platform/storage.ts";
import {
  FILE_KINDS,
  KIND_ICON,
  KindTile,
  Marked,
  TITLE_MAX,
  useActorName,
  useRefetch,
  useRelativeTime,
} from "../shared.tsx";
import { NewDocumentDialog } from "./NewDocument.tsx";
import { Preview } from "./Preview.tsx";
import { useBlobUrl } from "./preview-parts.tsx";
import { Trash } from "./Trash.tsx";
import { UploadTray } from "./UploadTray.tsx";
import { useUploadQueue } from "./upload-queue.ts";

/** The list is asked again this often, for files of channels whose events don't reach this person. */
const REFRESH_MS = 60_000;
const CONTENT_HITS = 10;

const positive = z.coerce.number().int().positive();
export const DriveAddress = z.object({
  file: z.string().min(1).optional(),
  v: positive.optional(),
  /** The page the search cited. */
  p: positive.optional(),
  trash: z.literal("1").optional(),
});
export type DriveAddress = z.infer<typeof DriveAddress>;
const EMPTY: DriveAddress = {};

const View = z.enum(["grid", "list"]);
type Who = "all" | "agent" | "person";

export function DriveScreen() {
  const { workspaceId } = useRouteParams("files");
  // Another workspace is another Drive: its own queue, so nothing picked here goes up there.
  return <Drive key={workspaceId} workspaceId={workspaceId} />;
}

function Drive({ workspaceId }: { workspaceId: string }) {
  const t = useMessages("files");
  const address = useSearch(DriveAddress, EMPTY);
  const go = useGo();
  const open = useCallback(
    (next: DriveAddress, replace = false) =>
      void go(
        "files",
        { workspaceId },
        { search: { ...next, v: next.v?.toString(), p: next.p?.toString() }, replace },
      ),
    [go, workspaceId],
  );
  const refetch = useRefetch();
  const uploads = useUploadQueue(
    workspaceId,
    () => void refetch([{ method: "listFiles", args: { workspaceId } }]),
  );
  const picker = useRef<HTMLInputElement>(null);
  const [creating, setCreating] = useState(false);
  const inTrash = address.trash === "1";
  useDocumentTitle(inTrash ? t("trash.title") : t("drive.title"));

  const drop = (event: DragEvent) => {
    if (inTrash) return;
    event.preventDefault();
    uploads.add([...event.dataTransfer.files]);
  };

  // The screen's one primary action, and the rest of what it does in the "more" menu.
  const actions = (
    <>
      <Menu>
        <MenuTrigger asChild>
          <Button variant="quiet" icon={<Icon icon={MoreHorizontal} />} aria-label={t("drive.more")} />
        </MenuTrigger>
        <MenuContent align="end">
          <MenuItem icon={<Icon icon={FilePlus} />} onSelect={() => setCreating(true)}>
            {t("drive.newDocument")}
          </MenuItem>
          <MenuItem icon={<Icon icon={Trash2} />} onSelect={() => open({ trash: "1" })}>
            {t("trash.open")}
          </MenuItem>
        </MenuContent>
      </Menu>
      <Button variant="primary" icon={<Icon icon={Upload} />} onClick={() => picker.current?.click()}>
        {t("drive.upload")}
      </Button>
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        aria-label={t("drive.upload")}
        data-testid="files-upload"
        onChange={(event) => {
          const files = [...(event.target.files ?? [])];
          event.target.value = "";
          uploads.add(files);
        }}
      />
    </>
  );

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a drop target for files; the Upload button is the keyboard's way in.
    <div
      className="drive"
      onDragOver={(event) => {
        if (!inTrash) event.preventDefault();
      }}
      onDrop={drop}
    >
      <Screen>
        {/* Screens carry no visible title; the outline still has one. */}
        <h1 className="vr-visually-hidden">{inTrash ? t("trash.title") : t("drive.title")}</h1>
        {inTrash ? (
          <>
            <nav className="drive__path" aria-label={t("path.label")}>
              <button type="button" className="drive__crumb" onClick={() => open({})}>
                {t("drive.title")}
              </button>
              <span aria-hidden="true">/</span>
              <span aria-current="page">{t("trash.title")}</span>
            </nav>
            <Trash workspaceId={workspaceId} />
          </>
        ) : (
          <FileList
            workspaceId={workspaceId}
            address={address}
            open={open}
            actions={actions}
            onUpload={() => picker.current?.click()}
          />
        )}
        <UploadTray queue={uploads} />
      </Screen>
      {creating && (
        <NewDocumentDialog
          workspaceId={workspaceId}
          onClose={() => setCreating(false)}
          onCreated={(file) => {
            setCreating(false);
            open({ file: file.id });
          }}
        />
      )}
      {address.file !== undefined && !inTrash && (
        <Preview
          workspaceId={workspaceId}
          fileId={address.file}
          {...(address.v !== undefined && { version: address.v })}
          {...(address.p !== undefined && { page: address.p })}
          onClose={() => open({})}
          onVersion={(v) => open({ file: address.file, ...(v !== undefined && { v }) }, true)}
        />
      )}
    </div>
  );
}

function FileList({
  workspaceId,
  address,
  open,
  actions,
  onUpload,
}: {
  workspaceId: string;
  address: DriveAddress;
  open: (next: DriveAddress) => void;
  actions: ReactNode;
  onUpload: () => void;
}) {
  const t = useMessages("files");
  const { store } = useRuntime();
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<FileKind | null>(null);
  const [who, setWho] = useState<Who>("all");
  const [view, setView] = useState(() => readStored(store, STORAGE_KEYS.filesView, View) ?? "list");
  const q = useDeferredValue(query.trim());
  const list = useApiQuery(
    "listFiles",
    { workspaceId, ...(q !== "" && { query: { q } }) },
    { refetchInterval: REFRESH_MS, refetchOnMount: "always", placeholderData: (previous) => previous },
  );

  const all = list.data ?? [];
  const kinds = FILE_KINDS.filter((candidate) => all.some((file) => file.kind === candidate));
  const shown = all.filter(
    (file) => (kind === null || file.kind === kind) && (who === "all" || file.createdBy.type === who),
  );
  const filtered = q !== "" || kind !== null || who !== "all";
  const clear = () => {
    setQuery("");
    setKind(null);
    setWho("all");
  };

  // A channel file's events only reach the channel's subscribers: each time the list is asked again
  // (on open and every minute), the open file is asked again too, straight from the server, so a file
  // deleted or no longer readable shows as gone whatever filter the list has on.
  const refetch = useRefetch();
  const openFile = address.file;
  const listedAt = list.dataUpdatedAt;
  useEffect(() => {
    if (openFile === undefined || listedAt === 0) return;
    void refetch([{ method: "getFile", args: { workspaceId, fileId: openFile } }]);
  }, [listedAt, openFile, refetch, workspaceId]);

  // With the preview open, the arrows move to the file beside it, in the list's order.
  useEffect(() => {
    const current = address.file;
    if (current === undefined) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT|VIDEO|AUDIO)$/.test(target.tagName))
      ) {
        return;
      }
      const at = shown.findIndex((file) => file.id === current);
      const next = shown[at + (event.key === "ArrowRight" ? 1 : -1)];
      if (at < 0 || next === undefined) return;
      event.preventDefault();
      open({ file: next.id });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [address.file, shown, open]);

  const empty = !list.isPending && !list.isError && all.length === 0 && !filtered;
  const bar = (
    <div className="drive__bar">
      {!empty && list.data !== undefined && (
        <>
          <Input
            type="search"
            className="drive__search"
            value={query}
            maxLength={TITLE_MAX}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t("drive.search")}
            aria-label={t("drive.search")}
          />
          <Filters
            who={who}
            kind={kind}
            kinds={kinds}
            onWho={setWho}
            onKind={setKind}
            onClear={filtered ? clear : undefined}
          />
          <Button
            variant="quiet"
            icon={<Icon icon={LayoutGrid} />}
            aria-label={t("drive.view.grid")}
            title={t("drive.view.grid")}
            aria-pressed={view === "grid"}
            onClick={() => {
              const next = view === "grid" ? "list" : "grid";
              setView(next);
              writeStored(store, STORAGE_KEYS.filesView, next);
            }}
          />
        </>
      )}
      <span className="drive__actions">{actions}</span>
    </div>
  );

  if (list.isError && list.data === undefined) {
    return (
      <>
        {bar}
        <ScreenError
          title={t("drive.failed")}
          error={list.error}
          onRetry={() => void list.refetch()}
          namespace="files"
        />
      </>
    );
  }
  if (list.isPending) {
    return (
      <>
        {bar}
        <ScreenLoading />
      </>
    );
  }
  if (empty) {
    return (
      <>
        {bar}
        <EmptyState
          title={t("drive.empty.title")}
          action={
            <Button variant="primary" icon={<Icon icon={Upload} />} onClick={onUpload}>
              {t("drive.upload")}
            </Button>
          }
        />
      </>
    );
  }

  return (
    <>
      {bar}
      {shown.length === 0 ? (
        <EmptyState
          title={t("drive.none.title")}
          action={
            <Button variant="quiet" onClick={clear}>
              {t("drive.none.clear")}
            </Button>
          }
        />
      ) : view === "grid" ? (
        <ul className="drive-grid" aria-label={t("drive.list")}>
          {shown.map((file) => (
            <ThumbItem
              key={file.id}
              workspaceId={workspaceId}
              file={file}
              onOpen={() => open({ file: file.id })}
            />
          ))}
        </ul>
      ) : (
        <Group list aria-label={t("drive.list")}>
          {shown.map((file) => (
            <FileRow
              key={file.id}
              workspaceId={workspaceId}
              file={file}
              onOpen={() => open({ file: file.id })}
            />
          ))}
        </Group>
      )}
      {q.length >= 2 && <ContentHits workspaceId={workspaceId} q={q} open={open} />}
    </>
  );
}

/** Who made a file and what kind it is, both in one menu: the button says what is on. */
function Filters({
  who,
  kind,
  kinds,
  onWho,
  onKind,
  onClear,
}: {
  who: Who;
  kind: FileKind | null;
  kinds: readonly FileKind[];
  onWho: (who: Who) => void;
  onKind: (kind: FileKind | null) => void;
  onClear: (() => void) | undefined;
}) {
  const t = useMessages("files");
  const on = [who === "all" ? null : t(`drive.who.${who}`), kind === null ? null : t(`kind.${kind}`)].filter(
    (part): part is string => part !== null,
  );
  return (
    <Menu>
      <MenuTrigger asChild>
        <Button variant="quiet" icon={<Icon icon={ListFilter} />} title={t("drive.filters")}>
          {on.length === 0 ? t("drive.filter") : on.join(", ")}
        </Button>
      </MenuTrigger>
      <MenuContent align="end">
        <MenuLabel>{t("drive.filterWho")}</MenuLabel>
        <MenuRadioGroup value={who} onValueChange={(value) => onWho(value as Who)}>
          {(["all", "person", "agent"] as const).map((choice) => (
            <MenuRadioItem key={choice} value={choice}>
              {t(`drive.who.${choice}`)}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
        <MenuSeparator />
        <MenuLabel>{t("drive.filterKind")}</MenuLabel>
        <MenuRadioGroup
          value={kind ?? "all"}
          onValueChange={(value) => onKind(value === "all" ? null : (value as FileKind))}
        >
          <MenuRadioItem value="all">{t("drive.kind.all")}</MenuRadioItem>
          {kinds.map((choice) => (
            <MenuRadioItem key={choice} value={choice}>
              {t(`kind.${choice}`)}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
        {onClear !== undefined && (
          <>
            <MenuSeparator />
            <MenuItem onSelect={onClear}>{t("drive.none.clear")}</MenuItem>
          </>
        )}
      </MenuContent>
    </Menu>
  );
}

/** One file as a row: its kind, its name, who changed it last and when, and its kind and version. */
function FileRow({
  workspaceId,
  file,
  onOpen,
}: {
  workspaceId: string;
  file: DriveFile;
  onOpen: () => void;
}) {
  const t = useMessages("files");
  const name = useActorName(workspaceId);
  const when = useRelativeTime();
  return (
    <Row
      className="drive-row"
      leading={<KindTile kind={file.kind} />}
      title={file.title}
      detail={t("drive.changed", { name: name(file.updatedBy), when: when(file.updatedAt) })}
      value={t("drive.kindVersion", { kind: t(`kind.${file.kind}`), version: file.version })}
      onClick={onOpen}
    />
  );
}

/** One file in the thumbnail view: its picture (or its kind's glyph) and its name. */
function ThumbItem({
  workspaceId,
  file,
  onOpen,
}: {
  workspaceId: string;
  file: DriveFile;
  onOpen: () => void;
}) {
  const t = useMessages("files");
  return (
    <li className="drive-grid__item">
      <button type="button" className="drive-grid__open" onClick={onOpen}>
        {file.hasThumb === true ? (
          <Thumb workspaceId={workspaceId} file={file} />
        ) : (
          <span className="drive-grid__glyph" aria-hidden="true">
            <Icon icon={KIND_ICON[file.kind]} size="lg" />
          </span>
        )}
        <span className="drive-grid__name">{file.title}</span>
        <span className="drive-grid__meta">
          {t("drive.kindVersion", { kind: t(`kind.${file.kind}`), version: file.version })}
        </span>
      </button>
    </li>
  );
}

function Thumb({ workspaceId, file }: { workspaceId: string; file: DriveFile }) {
  const { url } = useBlobUrl({
    workspaceId,
    fileId: file.id,
    query: { version: file.version, format: "inline", variant: "thumb" },
  });
  if (url === undefined) {
    return (
      <span className="drive-grid__glyph" aria-hidden="true">
        <Icon icon={KIND_ICON[file.kind]} size="lg" />
      </span>
    );
  }
  return <img className="drive-grid__glyph" src={url} alt="" />;
}

/** Files whose text (a PDF, a document, slides) has the words: the snippet marked, and the page. */
function ContentHits({
  workspaceId,
  q,
  open,
}: {
  workspaceId: string;
  q: string;
  open: (next: DriveAddress) => void;
}) {
  const t = useMessages("files");
  const common = useMessages("common");
  const describe = useErrorMessage("files");
  const hits = useApiQuery("getSearch", { workspaceId, query: { q, kinds: ["file"], limit: CONTENT_HITS } });
  if (hits.isError) {
    return (
      <Callout
        className="drive__hits-failed"
        tone="danger"
        role="alert"
        title={t("drive.inContentFailed")}
        actions={
          <Button size="sm" onClick={() => void hits.refetch()}>
            {common("action.retry")}
          </Button>
        }
      >
        {describe(hits.error)}
      </Callout>
    );
  }
  const list = hits.data ?? [];
  if (list.length === 0) return null;
  return (
    <Group label={t("drive.inContent")}>
      {list.map((hit) => (
        <Row
          key={`${hit.sourceId}:${hit.page ?? 0}`}
          className="drive-row"
          title={hit.title ?? hit.sourceId}
          detail={<Marked text={hit.snippet} query={q} />}
          {...(hit.page != null && { value: t("page", { page: hit.page }) })}
          onClick={() => open({ file: hit.sourceId, ...(hit.page != null && { p: hit.page }) })}
        />
      ))}
    </Group>
  );
}
