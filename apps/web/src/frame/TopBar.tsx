import { Button, Icon, Menu, MenuContent, MenuTrigger } from "@vanr/ui";
import { Bell, Ellipsis, House, Menu as MenuIcon, PanelLeft, Search } from "lucide-react";
import { createContext, type ReactNode, type Ref, useContext } from "react";
import { createPortal } from "react-dom";
import { AppLink } from "../app/navigation.tsx";
import { useMessages } from "../i18n/react.tsx";
import { Shortcut } from "./Shortcut.tsx";

type Slots = { readonly action: HTMLElement | null; readonly more: HTMLElement | null };

export const TopBarSlotsContext = createContext<Slots>({ action: null, more: null });

export function TopBarAction({ children }: { children: ReactNode }) {
  const { action } = useContext(TopBarSlotsContext);
  return action === null ? null : createPortal(children, action);
}

export function TopBarMore({ children }: { children: ReactNode }) {
  const t = useMessages("shell");
  const { more } = useContext(TopBarSlotsContext);
  if (more === null) return null;
  return createPortal(
    <Menu>
      <MenuTrigger asChild>
        <Button variant="ghost" icon={<Icon icon={Ellipsis} />} aria-label={t("bar.more")} />
      </MenuTrigger>
      <MenuContent align="end">{children}</MenuContent>
    </Menu>,
    more,
  );
}

export type TopBarProps = {
  workspaceId: string;
  docked: boolean;
  listCollapsed: boolean;
  onToggleList: () => void;
  toggleRef: Ref<HTMLButtonElement>;
  home: boolean;
  news: boolean;
  agentName: string | undefined;
  onAsk: () => void;
  actionSlot: Ref<HTMLDivElement>;
  moreSlot: Ref<HTMLDivElement>;
};

export function TopBar(props: TopBarProps) {
  const t = useMessages("shell");
  const { workspaceId, docked, listCollapsed, home, news, agentName } = props;
  const ask = agentName === undefined ? t("search.open") : t("ask.open", { name: agentName });
  return (
    <header className="bar">
      <Button
        ref={props.toggleRef}
        variant="ghost"
        icon={<Icon icon={docked ? PanelLeft : MenuIcon} />}
        aria-label={docked ? t(listCollapsed ? "sidebar.show" : "sidebar.hide") : t("sidebar.open")}
        aria-expanded={!listCollapsed}
        onClick={props.onToggleList}
      />
      <AppLink
        className="bar__home"
        data-here={home || undefined}
        route="home"
        params={{ workspaceId }}
        exact
      >
        <Icon icon={House} />
        <span>{t("route.home")}</span>
      </AppLink>
      <div className="bar__end">
        <div className="bar__slot" ref={props.actionSlot} />
        <div className="bar__slot" ref={props.moreSlot} />
        <AppLink
          className="bar__bell"
          route="notifications"
          params={{ workspaceId }}
          aria-label={t(news ? "bell.news" : "bell.label")}
        >
          <Icon icon={Bell} />
          {news && <span className="bar__dot" aria-hidden="true" />}
        </AppLink>
        <button type="button" className="bar__ask" onClick={props.onAsk}>
          <Icon icon={Search} size="sm" />
          <span className="bar__ask-text">{ask}</span>
          <Shortcut letter="K" />
        </button>
      </div>
    </header>
  );
}
