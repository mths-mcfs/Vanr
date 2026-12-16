// The rail, on the frame and apart from the card: the workspace, the six places, and at its foot the
// settings and the person. Always on screen beside the card; on a narrow window it opens with the
// column, in the drawer. The Decisions place carries the one count of what waits for the person; the
// Conversations place a dot while something is unread.
import type { Agent, Me, WorkspaceSummary } from "@vanr/contract";
import {
  AgentSigil,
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
import { type MouseEvent, useRef } from "react";
import { AppLink, useGo } from "../app/navigation.tsx";
import { APPEARANCE, choiceOf, useAppearance } from "../app/theme.tsx";
import { ServerProblem, useSubmit } from "../areas/account/shared.tsx";
import { LOCALES } from "../i18n/locales.ts";
import { useLocale, useMessages } from "../i18n/react.tsx";
import { useSignOut } from "../session/react.tsx";
import { useCurrentRouteId } from "./hooks.ts";
import { PLACES, type Place, placeOf, SETTINGS_PLACE, visibleSettingsFor } from "./sections.ts";
import { type NavCount, navCountState } from "./waiting.ts";

type MenuProps = {
  me: Me;
  workspace: WorkspaceSummary;
  /** Moves focus to the open screen: where it goes after a menu sent the person somewhere. */
  focusContent: () => void;
};

export type RailProps = MenuProps & {
  /** The workspace's Principal Agent, once known: its face is the first place. */
  principal: Agent | undefined;
  /** What waits for the person's decision; nothing while it is not known. */
  decisions: NavCount | undefined;
  /** Some conversation has something unread. */
  unread: boolean;
  /** Called when a click on a place is about to open another place (in the drawer, which stays open). */
  onPlace?: () => void;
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

function WorkspaceMenu({ me, workspace, focusContent }: MenuProps) {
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

function PersonMenu({ me, workspace, focusContent }: MenuProps) {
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

/** The number on the Decisions place: exact, capped, or a lower bound when older items were not checked. */
function badgeOf(value: NavCount | undefined): string | null {
  const { count, atLeast, active } = navCountState(value);
  if (!active) return null;
  if (atLeast && count === 0) return "…";
  if (count > 99) return "99+";
  return atLeast ? `${count}+` : String(count);
}

export function Rail({ me, workspace, principal, decisions, unread, focusContent, onPlace }: RailProps) {
  const t = useMessages("shell");
  const open = placeOf(useCurrentRouteId());
  const workspaceId = workspace.id;
  const firstSection = visibleSettingsFor(workspace.role)[0] ?? "profile";
  const nameOf = (place: Place) =>
    place.id === "scout" ? (principal?.name ?? t("rail.scout")) : t(`rail.${place.id}`);
  const labelOf = (place: Place) => {
    const label = nameOf(place);
    if (place.id === "conversations" && unread) return t("nav.unread", { label });
    if (place.id !== "decisions") return label;
    const { count, atLeast, active } = navCountState(decisions);
    if (!active) return label;
    if (!atLeast) return t("nav.count", { label, count });
    return count === 0 ? t("nav.countUnchecked", { label }) : t("nav.countAtLeast", { label, count });
  };
  const link = (place: Place) => {
    const badge = place.id === "decisions" ? badgeOf(decisions) : null;
    const glyph =
      place.id === "scout" && principal !== undefined ? (
        <AgentSigil agentId={principal.id} name="" size="sm" aria-hidden="true" />
      ) : (
        <Icon icon={place.icon} />
      );
    const current = open?.id === place.id;
    const props = {
      className: "rail__place",
      "aria-label": labelOf(place),
      current,
      // A plain click elsewhere navigates; a modified one opens a new window and leaves this one as it is.
      onClick: (event: MouseEvent) => {
        const plain =
          event.button === 0 && !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey);
        if (plain && !current) onPlace?.();
      },
      children: (
        <>
          {glyph}
          {badge !== null && (
            <span className="rail__badge" aria-hidden="true">
              {badge}
            </span>
          )}
          {place.id === "conversations" && unread && <span className="rail__dot" aria-hidden="true" />}
        </>
      ),
    };
    return (
      <Tooltip content={nameOf(place)} side="right">
        {place.route === "settings" ? (
          <AppLink {...props} route="settings" params={{ workspaceId, section: firstSection }} />
        ) : (
          <AppLink {...props} route={place.route} params={{ workspaceId }} />
        )}
      </Tooltip>
    );
  };
  return (
    <div className="rail">
      <WorkspaceMenu me={me} workspace={workspace} focusContent={focusContent} />
      <nav aria-label={t("nav.label")}>
        <ul className="rail__places">
          {PLACES.map((place) => (
            <li key={place.id}>{link(place)}</li>
          ))}
        </ul>
      </nav>
      <div className="rail__foot">
        {link(SETTINGS_PLACE)}
        <PersonMenu me={me} workspace={workspace} focusContent={focusContent} />
      </div>
    </div>
  );
}
