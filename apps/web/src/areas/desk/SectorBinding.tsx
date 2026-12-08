import { useApiQuery } from "@vanr/client/react";
import type * as T from "@vanr/contract";
import * as UI from "@vanr/ui";
import { useMessages } from "../../i18n/react.tsx";

const NONE = "__none__";

/**
 * Where the bound intake process stands. The runtime offers `trigger_sector_process` only for an active process,
 * so a draft, paused, archived or vanished one never starts.
 */
export type IntakeState =
  | { kind: "none" | "loading" | "failed" | "active" | "missing" }
  | { kind: "inactive"; process: T.Process };

/** The sector's processes a bridge may start (the active ones), and where the bound one stands. */
export function useIntake(workspaceId: string, sectorId: string | null, intakeProcessId: string | null) {
  const q = useApiQuery(
    "listProcesses",
    { workspaceId, query: { sectorId: sectorId ?? "" } },
    { enabled: sectorId !== null },
  );
  const all = (q.data ?? []).filter((p) => p.sectorId === sectorId);
  const bound = all.find((p) => p.id === intakeProcessId);
  const state: IntakeState =
    intakeProcessId === null
      ? { kind: "none" }
      : q.isError
        ? { kind: "failed" }
        : q.isPending
          ? { kind: "loading" }
          : !bound
            ? { kind: "missing" }
            : bound.status === "active"
              ? { kind: "active" }
              : { kind: "inactive", process: bound };
  return { active: all.filter((p) => p.status === "active"), state };
}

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
  const intake = useIntake(workspaceId, sectorId, intakeProcessId);
  const sectors = (sectorsQuery.data ?? []).filter((s) => s.archivedAt === null);
  const bound = sectors.find((s) => s.id === sectorId);
  const status = (p: T.Process) => (p.status === "active" ? "" : t(`deskRuntime.intake.status.${p.status}`));
  const st = intake.state;
  // The bound process stays visible (and selected) when it is not one the bridge may start, so the warning has a name.
  const stuck =
    st.kind === "inactive"
      ? {
          id: st.process.id,
          label: t("deskRuntime.intake.inactiveOption", {
            name: st.process.name,
            status: status(st.process),
          }),
        }
      : st.kind === "missing" && intakeProcessId
        ? { id: intakeProcessId, label: t("deskRuntime.intake.missing") }
        : null;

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
          {intake.active.map((p) => (
            <UI.SelectItem key={p.id} value={p.id}>
              {p.name}
            </UI.SelectItem>
          ))}
          {stuck && (
            <UI.SelectItem key={stuck.id} value={stuck.id} disabled>
              {stuck.label}
            </UI.SelectItem>
          )}
        </UI.Select>
      </UI.Field>
      {st.kind === "inactive" && (
        <UI.Callout tone="warning">
          {t("deskRuntime.intake.inactiveNotice", { name: st.process.name, status: status(st.process) })}
        </UI.Callout>
      )}
      {st.kind === "missing" && (
        <UI.Callout tone="warning">{t("deskRuntime.intake.missingNotice")}</UI.Callout>
      )}
      {st.kind === "failed" && <UI.Callout tone="warning">{t("deskRuntime.intake.failed")}</UI.Callout>}
    </section>
  );
}
