import { can } from "@vanr/contract";
import { EmptyState, Screen } from "@vanr/ui";
import { type ComponentType, Suspense, use, useEffect, useRef } from "react";
import { loadSettingsSection } from "../../app/areas.ts";
import { AppLink, useGo, useRouteParams } from "../../app/navigation.tsx";
import { useDocumentTitle } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { SETTINGS_SECTIONS, type SettingsSection } from "../../routes.ts";
import { useSession } from "../../session/react.tsx";

const SECTIONS = Object.keys(SETTINGS_SECTIONS).filter(
  (name): name is SettingsSection => name in SETTINGS_SECTIONS,
);

/**
 * Who may open each section. A section the role may not open is left out of the list, and its
 * address shows why instead of its content. The server enforces the same rules on every call.
 */
const SECTION_PERMISSION: { readonly [S in SettingsSection]: Parameters<typeof can>[1] } = {
  general: "read",
  profile: "read",
  members: "read",
  storage: "configure",
  agent: "manage_agents",
  runners: "read",
  connectors: "configure",
  "data-sources": "configure",
  bridges: "configure",
  access: "manage_agents",
  usage: "view_usage",
  mcp: "read",
};

const loaded = new Map<SettingsSection, Promise<ComponentType | undefined>>();

/** The content the owning area built for a section, or the plain "not in this build" line. */
function SectionBody({ section }: { section: SettingsSection }) {
  const common = useMessages("common");
  let pending = loaded.get(section);
  if (pending === undefined) {
    pending = loadSettingsSection(section);
    loaded.set(section, pending);
  }
  const Body = use(pending);
  return Body === undefined ? <p className="page__muted">{common("screen.reserved")}</p> : <Body />;
}

/**
 * The frame of the settings: the sections the person may open and the open one. Each section's
 * content comes from the area that owns it (SETTINGS_SECTIONS); an address with an unknown section
 * opens General. The frame gives the section its content column (a narrow Screen), so a section
 * renders its groups directly. The titles are for assistive tech only: the list of sections already
 * says which one is open, and each section opens with its identity row. The list is a stand-in
 * until the shell's context column lists the sections.
 */
export function SettingsScreen() {
  const t = useMessages("shell");
  const go = useGo();
  const { me } = useSession();
  const { workspaceId, section: raw } = useRouteParams("settings");
  const section = SECTIONS.find((name) => name === raw);
  const role = me?.workspaces.find((workspace) => workspace.id === workspaceId)?.role ?? "member";
  const open = SECTIONS.filter((name) => can(role, SECTION_PERMISSION[name]));
  const nav = useRef<HTMLElement>(null);
  useDocumentTitle(section === undefined ? t("route.settings") : t(`settings.${section}`));
  useEffect(() => {
    if (section === undefined) void go("settings", { workspaceId, section: "general" }, { replace: true });
  }, [section, go, workspaceId]);
  // On a phone the list scrolls sideways: the open section, even one reached by a link, stays in view.
  useEffect(() => {
    nav.current
      ?.querySelector(`[data-section="${section}"]`)
      ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [section]);
  if (section === undefined) return null;
  const allowed = open.includes(section);
  return (
    <div className="settings">
      <h1 className="vr-visually-hidden">{t("route.settings")}</h1>
      <nav aria-label={t("settings.sections")} ref={nav} className="settings__nav">
        <ul>
          {open.map((name) => (
            <li key={name}>
              <AppLink
                className="settings__link"
                data-section={name}
                route="settings"
                params={{ workspaceId, section: name }}
              >
                {t(`settings.${name}`)}
              </AppLink>
            </li>
          ))}
        </ul>
      </nav>
      <Screen width="narrow" className="settings__screen" role="region" aria-labelledby="settings-section">
        <h2 className="vr-visually-hidden" id="settings-section">
          {t(`settings.${section}`)}
        </h2>
        {allowed ? (
          // Keyed by workspace: a draft or a pending confirmation never carries over to another one.
          <Suspense fallback={null}>
            <SectionBody key={`${workspaceId}/${section}`} section={section} />
          </Suspense>
        ) : (
          <EmptyState title={t("settings.locked.title")} description={t("settings.locked.body")} />
        )}
      </Screen>
    </div>
  );
}
