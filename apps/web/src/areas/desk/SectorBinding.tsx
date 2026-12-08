import { useApiQuery } from "@vanr/client/react";
import * as UI from "@vanr/ui";
import { useMessages } from "../../i18n/react.tsx";

const NONE = "__none__";

/** The banner of a bridge with no sector: it never replies on its own until it has one (P4). */
export function UnboundBanner() {
  const t = useMessages("desk");
  return (
    <UI.Callout tone="warning" title={t("deskRuntime.unbound.title")}>
      <p>{t("deskRuntime.unbound.body")}</p>
    </UI.Callout>
  );
}

export function SectorBinding({
  workspaceId,
  sectorId,
  intakeProcessId,
  onChange,
}: {
  workspaceId: string;
  sectorId: string | null;
  intakeProcessId: string | null;
  onChange: (next: { sectorId: string | null; intakeProcessId: string | null }) => void;
}) {
  const t = useMessages("desk");
  const sectorsQuery = useApiQuery("listSectors", { workspaceId, query: {} });
  const processesQuery = useApiQuery(
    "listProcesses",
    { workspaceId, query: { sectorId: sectorId ?? "" } },
    { enabled: sectorId !== null },
  );
  const sectors = (sectorsQuery.data ?? []).filter((s) => s.archivedAt === null);
  const processes = (processesQuery.data ?? []).filter(
    (p) => p.sectorId === sectorId && p.status !== "archived",
  );
  const bound = sectors.find((s) => s.id === sectorId);

  return (
    <section className="desk-grid" aria-label={t("deskRuntime.sector.section")}>
      <h3 className="desk-strong desk-section-title">{t("deskRuntime.sector.section")}</h3>
      {sectorId === null && <UnboundBanner />}
      {bound?.status === "paused" && (
        <UI.Callout tone="warning">{t("deskRuntime.sector.pausedNotice", { name: bound.name })}</UI.Callout>
      )}
      <UI.Field
        label={t("deskRuntime.sector.label")}
        hint={t("deskRuntime.sector.hint")}
        error={sectorsQuery.isError ? t("deskRuntime.sector.failed") : undefined}
      >
        <UI.Select
          value={sectorId ?? NONE}
          onValueChange={(v) => onChange({ sectorId: v === NONE ? null : v, intakeProcessId: null })}
        >
          <UI.SelectItem value={NONE}>{t("deskRuntime.sector.none")}</UI.SelectItem>
          {sectors.map((s) => (
            <UI.SelectItem key={s.id} value={s.id}>
              {s.status === "paused" ? t("deskRuntime.sector.pausedOption", { name: s.name }) : s.name}
            </UI.SelectItem>
          ))}
        </UI.Select>
      </UI.Field>
      <UI.Field
        label={t("deskRuntime.intake.label")}
        hint={t(sectorId === null ? "deskRuntime.intake.needsSector" : "deskRuntime.intake.hint")}
        disabled={sectorId === null}
      >
        <UI.Select
          value={intakeProcessId ?? NONE}
          disabled={sectorId === null}
          onValueChange={(v) => onChange({ sectorId, intakeProcessId: v === NONE ? null : v })}
        >
          <UI.SelectItem value={NONE}>{t("deskRuntime.intake.none")}</UI.SelectItem>
          {processes.map((p) => (
            <UI.SelectItem key={p.id} value={p.id}>
              {p.name}
            </UI.SelectItem>
          ))}
        </UI.Select>
      </UI.Field>
    </section>
  );
}
