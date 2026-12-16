// Everything about a page that is not its text, in one drawer beside it: the facts first (who changed it last,
// its versions, who reads it, how often agents read it), where it stands as the workspace's knowledge, then a
// row for each longer tool. A tool opens in the same drawer as a sub-view; the drawer and the view it shows
// are the page's address (`?about=`), so the browser's back goes from a tool to the drawer and then out.
// The drawer is not modal: the text stays in reach, to select a passage or follow a proposal beside it.
import { useApiQuery } from "@vanr/client/react";
import type { WikiPage } from "@vanr/contract";
import { Button, Group, Icon, Row, SwitchRow } from "@vanr/ui";
import { ArrowLeft, X } from "lucide-react";
import { type ReactNode, type RefObject, useEffect, useId, useLayoutEffect, useRef } from "react";
import { useMessages } from "../../../i18n/react.tsx";
import { useRelativeTime } from "../../../i18n/relative-time.tsx";
import { ActorFace, useActorName } from "../shared.tsx";
import { accessSummary } from "./Access.tsx";
import type { Review } from "./Annotations.tsx";

export const ABOUT_VIEWS = [
  "page",
  "properties",
  "notes",
  "watchers",
  "links",
  "history",
  "access",
  "promotion",
] as const;
export type AboutView = (typeof ABOUT_VIEWS)[number];

/** Where Escape belongs to what is being typed. */
const FIELD = "input, textarea, [contenteditable='true']";
const OPEN_POPUP = [
  '[role="listbox"]:not([hidden]):not([data-state="closed"])',
  '[role="menu"]:not([hidden]):not([data-state="closed"])',
  '[role="alertdialog"]:not([hidden]):not([data-state="closed"])',
  "dialog[open]",
].join(", ");
const OPEN_DIALOG = '[role="dialog"]:not([hidden]):not([data-state="closed"])';
const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function AboutDrawer({
  view,
  title,
  holdOpen,
  focusRequest = 0,
  returnFocusTo,
  onBack,
  onClose,
  children,
}: {
  view: AboutView;
  /** The view's name: the drawer's accessible name and its heading. */
  title: string;
  /** A save under way that must finish here (who reads the page): the drawer does not close meanwhile. */
  holdOpen: boolean;
  /** Incremented by external openers so focus moves into the panel even when `view` does not change. */
  focusRequest?: number;
  /** Latest external opener to restore focus to on close when focus remained inside the panel. */
  returnFocusTo?: RefObject<HTMLElement | null>;
  onBack: () => void;
  onClose: () => void;
  children: ReactNode;
}) {
  const t = useMessages("wiki");
  const common = useMessages("common");
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const openerRef = useRef<Element | null>(null);
  const fallbackRef = useRef(returnFocusTo);
  fallbackRef.current = returnFocusTo;
  const titleId = useId();

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-focus the panel when `view` or an external `focusRequest` changes.
  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (panel === null) return;
    const active = document.activeElement;
    if (
      !panel.contains(active) &&
      active instanceof HTMLElement &&
      active.isConnected &&
      active !== document.body &&
      active !== document.documentElement &&
      active.closest('[role="menu"]') === null
    ) {
      openerRef.current = active;
    }
    const focusPanel = () => {
      const target = panel.querySelector<HTMLElement>(FOCUSABLE) ?? closeRef.current ?? panel;
      target.focus();
    };
    focusPanel();
    const timer = setTimeout(() => {
      const now = document.activeElement;
      if (panel.isConnected && (now === null || now === document.body || now === document.documentElement)) {
        focusPanel();
      }
    }, 0);
    return () => clearTimeout(timer);
  }, [view, focusRequest]);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (panel === null) return;
    return () => {
      const active = document.activeElement;
      if (
        !(
          active === null ||
          active === document.body ||
          active === document.documentElement ||
          panel.contains(active)
        )
      )
        return;
      const explicit = fallbackRef.current?.current ?? null;
      if (fallbackRef.current) fallbackRef.current.current = null;
      const opener = openerRef.current;
      const validOpener =
        opener instanceof HTMLElement &&
        opener.isConnected &&
        opener !== document.body &&
        opener !== document.documentElement &&
        opener.closest('[role="menu"]') === null;
      const restore =
        explicit instanceof HTMLElement && explicit.isConnected ? explicit : validOpener ? opener : null;
      if (restore === null) return;
      queueMicrotask(() => {
        if (!panel.isConnected && restore.isConnected) restore.focus();
      });
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || holdOpen) return;
      if (event.target instanceof Element && event.target.closest(FIELD) !== null) return;
      if (document.querySelector(OPEN_POPUP) !== null) return;
      for (const dialog of document.querySelectorAll(OPEN_DIALOG)) {
        if (dialog === panelRef.current) continue;
        if (dialog.getAttribute("aria-modal") === "true" || !panelRef.current?.contains(event.target as Node))
          return;
      }
      event.preventDefault();
      onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [holdOpen, onClose]);

  return (
    <div
      ref={panelRef}
      role="dialog"
      aria-labelledby={titleId}
      tabIndex={-1}
      className="wiki-about"
      data-view={view}
    >
      <header className="wiki-about__head">
        {view !== "page" && (
          <Button
            size="sm"
            variant="ghost"
            icon={<Icon icon={ArrowLeft} />}
            aria-label={t("about.back")}
            disabled={holdOpen}
            onClick={onBack}
          />
        )}
        <h2 id={titleId} className="wiki-about__title">
          {title}
        </h2>
        <Button
          ref={closeRef}
          size="sm"
          variant="ghost"
          icon={<Icon icon={X} />}
          aria-label={common("action.close")}
          disabled={holdOpen}
          onClick={onClose}
        />
      </header>
      <div className="wiki-about__body">{children}</div>
    </div>
  );
}

/** The drawer's first view: the page's facts, where it stands and a row for each tool. */
export function AboutMain({
  workspaceId,
  page,
  review,
  agentName,
  mayShare,
  governance,
  provenance,
  onProvenance,
  onView,
}: {
  workspaceId: string;
  page: WikiPage;
  review: Review;
  agentName: (id: string) => string | undefined;
  /** This person may change who reads the page now. */
  mayShare: boolean;
  /** Where the page stands: its status, scope and kind. */
  governance: ReactNode;
  provenance: boolean;
  onProvenance: (on: boolean) => void;
  onView: (view: AboutView) => void;
}) {
  const t = useMessages("wiki");
  const when = useRelativeTime();
  const name = useActorName(workspaceId);
  const watchers = useApiQuery("listWikiWatchers", { workspaceId, query: { pageId: page.slug } });
  const panel = useApiQuery("getWikiPagePanel", { workspaceId, pageId: page.slug });
  const notes = review.notes.data;
  const openComments = (notes?.comments ?? []).filter(
    (each) => each.parentId === null && each.status === "open",
  ).length;
  const pending = (notes?.proposals ?? []).filter((each) => each.status === "pending").length;
  const readers = page.reads.agents.flatMap((id) => agentName(id) ?? []);
  const folder = page.folder === "" ? undefined : page.folder.split("/").join(" / ");

  return (
    <>
      <Group>
        <Row
          kind="property"
          title={t("about.changed")}
          value={
            <>
              <ActorFace actor={page.updatedBy} name={name(page.updatedBy)} />
              {t("about.changedBy", { who: name(page.updatedBy), when: when(page.updatedAt) })}
            </>
          }
        />
        <Row
          kind="property"
          title={t("page.history")}
          value={t("history.version", { version: page.version })}
          trailing="chevron"
          onClick={() => onView("history")}
        />
        <Row
          kind="property"
          title={t("access.who")}
          value={accessSummary(page, t) ?? t("access.workspace")}
          {...(mayShare && { trailing: "chevron" as const, onClick: () => onView("access") })}
        />
        <Row
          kind="property"
          title={t("about.reads")}
          {...(readers.length > 0 && { detail: readers.join(", ") })}
          value={t("side.readCount", { count: page.reads.total })}
        />
      </Group>
      {governance}
      <Group label={t("about.details")}>
        <Row
          kind="property"
          title={t("props.label")}
          {...(folder !== undefined && { value: folder })}
          trailing="chevron"
          onClick={() => onView("properties")}
        />
        <Row
          kind="property"
          title={t("about.notes")}
          {...(notes !== undefined && {
            value:
              pending > 0
                ? t("proposals.title", { count: pending })
                : t("comments.title", { count: openComments }),
            valueTone: pending > 0 && page.editable ? ("decision" as const) : ("muted" as const),
          })}
          trailing="chevron"
          onClick={() => onView("notes")}
        />
        <Row
          kind="property"
          title={t("watchers.title")}
          {...(watchers.data !== undefined && {
            value: t("about.watched", { count: watchers.data.length }),
          })}
          trailing="chevron"
          onClick={() => onView("watchers")}
        />
        <Row
          kind="property"
          title={t("about.links")}
          {...(panel.data !== undefined && {
            value:
              panel.data.inboundLinks.length === 0
                ? t("about.noBacklinks")
                : t("side.backlinks", { count: panel.data.inboundLinks.length }),
          })}
          trailing="chevron"
          onClick={() => onView("links")}
        />
        <SwitchRow
          title={t("provenance.toggle")}
          detail={t("about.provenanceHint")}
          checked={provenance}
          onCheckedChange={onProvenance}
        />
      </Group>
    </>
  );
}
