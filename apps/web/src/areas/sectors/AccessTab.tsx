// Who is in the sector and what it may use. Only its members and the workspace's admins see either list:
// anyone else is told so once, instead of two errors.
import { useApiQuery } from "@vanr/client/react";
import { Callout } from "@vanr/ui";
import { useMessages } from "../../i18n/react.tsx";
import { isForbidden, type SectorTabProps } from "./access.ts";
import { Grants } from "./Grants.tsx";
import { Members } from "./Members.tsx";

export function AccessTab(props: SectorTabProps) {
  const t = useMessages("sectors");
  const { workspaceId, sector } = props;
  const members = useApiQuery("listSectorMembers", { workspaceId, sectorId: sector.id });
  if (isForbidden(members.error)) {
    return (
      <section className="sector-tab" aria-label={t("tab.access")}>
        <Callout tone="info" title={t("access.forbidden.title")}>
          {t("access.forbidden.body")}
        </Callout>
      </section>
    );
  }
  return (
    <section className="sector-tab" aria-label={t("tab.access")}>
      <Members {...props} members={members} />
      {/* Asked only once the people came back: a refusal for one is a refusal for both. */}
      {members.data !== undefined && <Grants {...props} />}
    </section>
  );
}
