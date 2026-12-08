// The rail: the workspace, its eight places, how the interface looks and the person. Always on screen
// beside the content; on a narrow window it opens with the list, in the drawer.
import { useApiQuery } from "@vanr/client/react";
import type { Me, WorkspaceSummary } from "@vanr/contract";
import {
  Avatar,
  Icon,
  Menu,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
  Tooltip,
} from "@vanr/ui";
import { useRef } from "react";
import { AppLink, useGo } from "../app/navigation.tsx";
import { APPEARANCE, choiceOf, useAppearance } from "../app/theme.tsx";
import { ServerProblem, useSubmit } from "../areas/account/shared.tsx";
import { LOCALES } from "../i18n/locales.ts";
import { useLocale, useMessages } from "../i18n/react.tsx";
import { useSignOut } from "../session/react.tsx";
import { useCurrentRouteId } from "./hooks.ts";
import { PersonalizarPopover } from "./PersonalizarPopover.tsx";
import { SECTIONS, type SectionId, sectionOf } from "./sections.ts";
import { type NavCount, navCountState } from "./waiting.ts";

export type RailProps = {
  me: Me;
  workspace: WorkspaceSummary;
  /** What waits for the person in a place; nothing while it is not known. */
  counts: Partial<Record<SectionId, NavCount>>;
  /** Moves focus to the open screen: where it goes after a menu sent the person somewhere. */
  focusContent: () => void;
};

/**
 * Where focus goes when a menu closes. Dismissed, it returns to the button that opened it (the
 * menu's own rule). Closed by an item that goes somewhere, it moves to the content instead:
 * wrap that item's action in `leave`.
 */
function useMenuFocus(focusContent: () => void) {
  const leaving = useRef(false);
  return {
    leave: (action: () => void) => {
      leaving.current = true;
      action();
    },
    onCloseAutoFocus: (event: Event) => {
      if (!leaving.current) return;
      leaving.current = false;
      event.preventDefault();
      focusContent();
    },
  };
}

function WorkspaceMenu({ me, workspace, focusContent }: Omit<RailProps, "counts">) {
  const t = useMessages("shell");
  const go = useGo();
  const focus = useMenuFocus(focusContent);
  const workspaceId = workspace.id;
  return (
    <Menu>
      <MenuTrigger asChild>
        <button
          type="button"
          className="rail__workspace"
          title={workspace.name}
          aria-label={t("workspace.menu", { workspace: workspace.name })}
        >
          V
        </button>
      </MenuTrigger>
      <MenuContent side="right" onCloseAutoFocus={focus.onCloseAutoFocus}>
        <MenuLabel>{t("workspace.switch")}</MenuLabel>
        <MenuRadioGroup
          value={workspaceId}
          onValueChange={(next) => focus.leave(() => void go("home", { workspaceId: next }))}
        >
          {me.workspaces.map((candidate) => (
            <MenuRadioItem key={candidate.id} value={candidate.id}>
              {candidate.name}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
        <MenuSeparator />
        <MenuItem
          onSelect={() => focus.leave(() => void go("settings", { workspaceId, section: "members" }))}
        >
          {t("workspace.members")}
        </MenuItem>
        <MenuItem
          onSelect={() => focus.leave(() => void go("settings", { workspaceId, section: "general" }))}
        >
          {t("workspace.settings")}
        </MenuItem>
        <MenuSeparator />
        <MenuItem onSelect={() => focus.leave(() => void go("onboarding", {}))}>
          {t("workspace.create")}
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}

function PersonMenu({ me, workspace, focusContent }: Omit<RailProps, "counts">) {
  const t = useMessages("shell");
  const common = useMessages("common");
  const go = useGo();
  const focus = useMenuFocus(focusContent);
  const signOut = useSignOut();
  const leave = useSubmit(() => signOut());
  const { locale, setLocale } = useLocale();
  const { appearance, change } = useAppearance();
  return (
    <Menu>
      <MenuTrigger asChild>
        <button
          type="button"
          className="rail__person"
          title={me.user.name}
          aria-label={t("person.menu", { name: me.user.name })}
        >
          <Avatar name={me.user.name} {...(me.user.image !== null && { src: me.user.image })} />
        </button>
      </MenuTrigger>
      <MenuContent side="right" align="end" onCloseAutoFocus={focus.onCloseAutoFocus}>
        <MenuLabel>{me.user.email}</MenuLabel>
        <MenuItem
          onSelect={() =>
            focus.leave(() => void go("settings", { workspaceId: workspace.id, section: "profile" }))
          }
        >
          {t("person.profile")}
        </MenuItem>
        <MenuSeparator />
        <MenuLabel>{common("language.label")}</MenuLabel>
        <MenuRadioGroup
          value={locale}
          onValueChange={(value) => {
            const next = LOCALES.find((candidate) => candidate === value);
            if (next !== undefined) setLocale(next);
          }}
        >
          {LOCALES.map((candidate) => (
            <MenuRadioItem key={candidate} value={candidate}>
              {common(`language.${candidate}`)}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
        <MenuSeparator />
        <MenuLabel>{common("theme.label")}</MenuLabel>
        <MenuRadioGroup
          value={appearance.theme}
          onValueChange={(value) => {
            const next = choiceOf("theme", value);
            if (next !== undefined) change("theme", next);
          }}
        >
          {APPEARANCE.theme.map((candidate) => (
            <MenuRadioItem key={candidate} value={candidate}>
              {common(`theme.${candidate}`)}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
        <MenuSeparator />
        <MenuItem disabled={leave.busy} onSelect={() => void leave.run()}>
          {t("person.signOut")}
        </MenuItem>
      </MenuContent>
      <ServerProblem error={leave.error} waitUntil={leave.waitUntil} onRetry={() => void leave.run()} />
    </Menu>
  );
}

export function Rail({ me, workspace, counts, focusContent }: RailProps) {
  const t = useMessages("shell");
  const open = sectionOf(useCurrentRouteId());
  const workspaceId = workspace.id;
  // Chat is a conversation, not a list of them: the channel everyone is in, or the first one joined.
  const joined = useApiQuery("listChannels", { workspaceId }).data?.filter((channel) => channel.isMember);
  const channelId = (joined?.find((channel) => channel.isGeneral) ?? joined?.[0])?.id;
  return (
    <div className="rail">
      <WorkspaceMenu me={me} workspace={workspace} focusContent={focusContent} />
      <nav aria-label={t("nav.label")}>
        <ul className="rail__places">
          {SECTIONS.map(({ id, icon, route }) => {
            const label = t(`rail.${id}`);
            const { count, atLeast, active } = navCountState(counts[id]);
            const ariaLabel = !active
              ? label
              : atLeast
                ? count === 0
                  ? t("nav.countUnchecked", { label })
                  : t("nav.countAtLeast", { label, count })
                : t("nav.count", { label, count });
            const place = {
              className: "rail__place",
              "aria-label": ariaLabel,
              "aria-current": open?.id === id ? ("true" as const) : undefined,
              children: (
                <>
                  <Icon icon={icon} />
                  {active && <span className="rail__dot" data-decision={id === "decisions" || undefined} />}
                </>
              ),
            };
            return (
              <li key={id}>
                <Tooltip content={label} side="right">
                  {id === "chat" && channelId !== undefined ? (
                    <AppLink {...place} route="channel" params={{ workspaceId, channelId }} />
                  ) : (
                    <AppLink {...place} route={route} params={{ workspaceId }} exact={route === "home"} />
                  )}
                </Tooltip>
              </li>
            );
          })}
        </ul>
      </nav>
      <div className="rail__foot">
        <PersonalizarPopover />
        <PersonMenu me={me} workspace={workspace} focusContent={focusContent} />
      </div>
    </div>
  );
}
