import { EmptyState, Screen } from "@vanr/ui";
import { type ComponentType, Suspense, use, useEffect } from "react";
import { loadSettingsSection } from "../../app/areas.ts";
import { useGo, useRouteParams } from "../../app/navigation.tsx";
import { useDocumentTitle } from "../../app/screens.tsx";
import { canOpenSettingsSection } from "../../frame/sections.ts";
import { useMessages } from "../../i18n/react.tsx";
import { SETTINGS_SECTIONS, type SettingsSection } from "../../routes.ts";
import { useSession } from "../../session/react.tsx";

const SECTIONS = Object.keys(SETTINGS_SECTIONS).filter(
  (name): name is SettingsSection => name in SETTINGS_SECTIONS,
);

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
 * The open settings section. Each section's content comes from the area that owns it
 * (SETTINGS_SECTIONS); an address with an unknown section opens General, and one the role may not
 * open says why instead. The sections are listed in the shell's context column, so this gives the
 * section only its content column (a narrow Screen), and a section renders its groups directly. The
 * titles are for assistive tech only: the column already says which section is open, and each
 * section opens with its identity row.
 */
export function SettingsScreen() {
  const t = useMessages("shell");
  const go = useGo();
  const { me } = useSession();
  const { workspaceId, section: raw } = useRouteParams("settings");
  const section = SECTIONS.find((name) => name === raw);
  const role = me?.workspaces.find((workspace) => workspace.id === workspaceId)?.role ?? "member";
  useDocumentTitle(section === undefined ? t("route.settings") : t(`settings.${section}`));
  useEffect(() => {
    if (section === undefined) void go("settings", { workspaceId, section: "general" }, { replace: true });
  }, [section, go, workspaceId]);
  if (section === undefined) return null;
  return (
    <Screen width="narrow" className="settings__screen" role="region" aria-labelledby="settings-section">
      <h1 className="vr-visually-hidden">{t("route.settings")}</h1>
      <h2 className="vr-visually-hidden" id="settings-section">
        {t(`settings.${section}`)}
      </h2>
      {canOpenSettingsSection(role, section) ? (
        // Keyed by workspace: a draft or a pending confirmation never carries over to another one.
        <Suspense fallback={null}>
          <SectionBody key={`${workspaceId}/${section}`} section={section} />
        </Suspense>
      ) : (
        <EmptyState title={t("settings.locked.title")} description={t("settings.locked.body")} />
      )}
    </Screen>
  );
}
