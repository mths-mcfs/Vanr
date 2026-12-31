import type { WikiCover, WikiPage, WikiPageSummary } from "@vanr/contract";
import { PRODUCT } from "@vanr/product";
import { Button, Icon, Popover, PopoverContent, PopoverTrigger } from "@vanr/ui";
import { ImagePlus, Maximize2, Minimize2, SmilePlus, Trash2 } from "lucide-react";
import { Fragment, type ReactNode, useMemo, useState } from "react";
import { AppLink } from "../../../app/navigation.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { CoverPicker, coverFileUrl } from "./CoverPicker.tsx";

export const PAGE_ICONS = [
  "📄",
  "📝",
  "📘",
  "📚",
  "🧠",
  "💡",
  "🎯",
  "🚀",
  "⚙️",
  "🔧",
  "🔒",
  "✅",
  "📋",
  "📊",
  "📈",
  "🗓️",
  "🧭",
  "🧩",
  "🔖",
  "💬",
  "🏗️",
  "🧪",
  "🎨",
  "🌱",
] as const;

const MAX_ANCESTOR_DEPTH = 20;

export const PAGE_WIDTH_KEY = `${PRODUCT.storagePrefix}wiki.pageWidth`;

export function readWidePreference(): boolean {
  try {
    return window.localStorage.getItem(PAGE_WIDTH_KEY) === "wide";
  } catch {
    return false;
  }
}

export function PageBreadcrumbs({
  workspaceId,
  page,
  pages,
}: {
  workspaceId: string;
  page: WikiPage;
  pages: readonly WikiPageSummary[];
}) {
  const t = useMessages("wiki");
  const ancestors = useMemo(() => {
    if (page.parentId == null) return [];
    const byId = new Map<string, WikiPageSummary>();
    for (const each of pages) {
      if (each.id !== undefined) byId.set(each.id, each);
    }
    const chain: WikiPageSummary[] = [];
    const seen = new Set<string>();
    if (page.id !== undefined) seen.add(page.id);
    let current: string | null = page.parentId;
    while (current !== null && !seen.has(current) && chain.length < MAX_ANCESTOR_DEPTH) {
      seen.add(current);
      const parent = byId.get(current);
      if (parent === undefined) break;
      chain.unshift(parent);
      current = parent.parentId ?? null;
    }
    return chain;
  }, [page.id, page.parentId, pages]);

  const folderSegments = useMemo(() => {
    if (ancestors.length > 0 || page.folder === "") return [];
    const segments: { path: string; label: string }[] = [];
    for (const part of page.folder.split("/")) {
      if (part === "") continue;
      const prev = segments.at(-1)?.path;
      segments.push({ path: prev === undefined ? part : `${prev}/${part}`, label: part });
    }
    return segments;
  }, [ancestors.length, page.folder]);

  return (
    <nav aria-label={t("page.breadcrumb")} className="wiki-page__crumbs">
      <AppLink route="wiki" params={{ workspaceId }}>
        {t("index.title")}
      </AppLink>
      {ancestors.map((ancestor) => (
        <Fragment key={ancestor.id ?? ancestor.slug}>
          <span aria-hidden="true"> / </span>
          <AppLink route="wikiPage" params={{ workspaceId, pageId: ancestor.slug }}>
            {ancestor.title}
          </AppLink>
        </Fragment>
      ))}
      {folderSegments.map((segment) => (
        <Fragment key={segment.path}>
          <span aria-hidden="true"> / </span>
          <AppLink route="wiki" params={{ workspaceId }}>
            {segment.label}
          </AppLink>
        </Fragment>
      ))}
      <span aria-hidden="true"> / </span>
      <span className="wiki-page__crumb-current" aria-current="page">
        {page.title}
      </span>
    </nav>
  );
}

export function PageCover({
  workspaceId,
  page,
  editable,
  busy,
  onCover,
}: {
  workspaceId: string;
  page: WikiPage;
  editable: boolean;
  busy: boolean;
  onCover: (cover: WikiCover | null) => Promise<unknown>;
}) {
  const t = useMessages("wiki");
  const cover = page.cover;
  if (cover == null) return null;
  return (
    <div
      className="wiki-cover"
      data-cover-preset={cover.kind === "preset" ? cover.value : undefined}
      data-testid="wiki-page-cover"
    >
      {cover.kind === "file" && (
        <img
          className="wiki-cover__img"
          src={coverFileUrl(workspaceId, cover.fileId)}
          alt=""
          style={cover.positionY !== undefined ? { objectPosition: `50% ${cover.positionY}%` } : undefined}
        />
      )}
      {editable && (
        <div className="wiki-cover__actions">
          <CoverPicker
            workspaceId={workspaceId}
            access={page.access}
            cover={cover}
            busy={busy}
            onSelect={onCover}
            trigger={
              <Button size="sm" variant="quiet">
                {t("cover.change")}
              </Button>
            }
          />
          <Button size="sm" variant="quiet" disabled={busy} onClick={() => void onCover(null)}>
            {t("cover.remove")}
          </Button>
        </div>
      )}
    </div>
  );
}

function IconPicker({
  icon,
  busy,
  onSelect,
  trigger,
}: {
  icon: string | null | undefined;
  busy: boolean;
  onSelect: (icon: string | null) => Promise<unknown>;
  trigger: ReactNode;
}) {
  const t = useMessages("wiki");
  const [open, setOpen] = useState(false);
  const pick = async (next: string | null) => {
    await onSelect(next);
    setOpen(false);
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent aria-label={t("icon.picker")} className="wiki-icon-picker">
        <div className="wiki-icon-picker__grid">
          {PAGE_ICONS.map((emoji) => (
            <button
              key={emoji}
              type="button"
              className="wiki-icon-picker__item"
              aria-label={emoji}
              aria-pressed={icon === emoji}
              disabled={busy}
              onClick={() => void pick(emoji)}
            >
              {emoji}
            </button>
          ))}
        </div>
        {icon != null && (
          <div className="wiki-icon-picker__actions">
            <Button
              size="sm"
              variant="quiet"
              icon={<Icon icon={Trash2} />}
              disabled={busy}
              onClick={() => void pick(null)}
            >
              {t("icon.remove")}
            </Button>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

export function PageHeader({
  workspaceId,
  page,
  editable,
  editing,
  wide,
  busy,
  onIcon,
  onCover,
  onToggleWide,
}: {
  workspaceId: string;
  page: WikiPage;
  editable: boolean;
  editing: boolean;
  wide: boolean;
  busy: boolean;
  onIcon: (icon: string | null) => Promise<unknown>;
  onCover: (cover: WikiCover | null) => Promise<unknown>;
  onToggleWide: () => void;
}) {
  const t = useMessages("wiki");
  const showControls = editable && editing;
  if (page.icon == null && !showControls) return null;

  return (
    <div className="wiki-doc__header">
      {page.icon != null &&
        (editable ? (
          <IconPicker
            icon={page.icon}
            busy={busy}
            onSelect={onIcon}
            trigger={
              <button
                type="button"
                className="wiki-doc__icon wiki-doc__icon--button"
                aria-label={t("icon.change")}
              >
                {page.icon}
              </button>
            }
          />
        ) : (
          <span className="wiki-doc__icon" aria-hidden="true">
            {page.icon}
          </span>
        ))}
      {showControls && (
        <div className="wiki-doc__controls">
          {page.icon == null && (
            <IconPicker
              icon={page.icon}
              busy={busy}
              onSelect={onIcon}
              trigger={
                <Button size="sm" variant="ghost" icon={<Icon icon={SmilePlus} />}>
                  {t("icon.add")}
                </Button>
              }
            />
          )}
          {page.cover == null && (
            <CoverPicker
              workspaceId={workspaceId}
              access={page.access}
              cover={page.cover}
              busy={busy}
              onSelect={onCover}
              trigger={
                <Button size="sm" variant="ghost" icon={<Icon icon={ImagePlus} />}>
                  {t("cover.add")}
                </Button>
              }
            />
          )}
          <Button
            size="sm"
            variant="ghost"
            icon={<Icon icon={wide ? Minimize2 : Maximize2} />}
            aria-pressed={wide}
            onClick={onToggleWide}
          >
            {wide ? t("page.widthNormal") : t("page.widthWide")}
          </Button>
        </div>
      )}
    </div>
  );
}
