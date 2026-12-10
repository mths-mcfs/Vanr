import { useApiQuery } from "@vanr/client/react";
import type * as T from "@vanr/contract";
import * as UI from "@vanr/ui";
import { Network } from "lucide-react";
import { useState } from "react";
import { useMessages } from "../../i18n/react.tsx";
import { ChoiceList } from "./ChoiceList.tsx";

const NONE = "__none__";

/** A sector's tone, the same on every screen: picked from its id. */
export function sectorTone(sectorId: string): UI.SectorTone {
  let hash = 0;
  for (const char of sectorId) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
  return UI.SECTOR_TONES[hash % UI.SECTOR_TONES.length] ?? "ink";
}

export function SectorTile({ sectorId, size = "sm" }: { sectorId: string; size?: UI.TileSize }) {
  return <UI.Tile tone={sectorTone(sectorId)} icon={Network} size={size} />;
}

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
  return { active: all.filter((p) => p.status === "active"), state, bound };
}

/**
 * The sector the bridge answers for, through the Principal Agent, and the one process a new conversation may start.
 * Each is a row; its chevron opens the choices in place.
 */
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
  const [picking, setPicking] = useState<"sector" | "intake" | null>(null);
  const sectorsQuery = useApiQuery("listSectors", { workspaceId, query: {} });
  const intake = useIntake(workspaceId, sectorId, intakeProcessId);
  const sectors = (sectorsQuery.data ?? []).filter((s) => s.archivedAt === null);
  const bound = sectors.find((s) => s.id === sectorId);
  const status = (p: T.Process) => (p.status === "active" ? "" : t(`deskRuntime.intake.status.${p.status}`));
  const st = intake.state;
  // The bound process stays listed (and chosen) when it is not one the bridge may start, so the warning has a name.
  const stuck =
    st.kind === "inactive"
      ? {
          value: st.process.id,
          label: t("deskRuntime.intake.inactiveOption", {
            name: st.process.name,
            status: status(st.process),
          }),
        }
      : st.kind === "missing" && intakeProcessId
        ? { value: intakeProcessId, label: t("deskRuntime.intake.missing") }
        : null;

  if (picking === "sector")
    return (
      <ChoiceList
        label={t("deskRuntime.sector.label")}
        note={t("deskRuntime.sector.hint")}
        value={sectorId ?? NONE}
        choices={[
          { value: NONE, label: t("deskRuntime.sector.none") },
          ...sectors.map((s) => ({
            value: s.id,
            label: s.status === "paused" ? t("deskRuntime.sector.pausedOption", { name: s.name }) : s.name,
            leading: <SectorTile sectorId={s.id} />,
          })),
        ]}
        onPick={(v) => {
          if (v !== (sectorId ?? NONE)) onChange({ sectorId: v === NONE ? null : v, intakeProcessId: null });
          setPicking(null);
        }}
        onBack={() => setPicking(null)}
      />
    );

  if (picking === "intake")
    return (
      <ChoiceList
        label={t("deskRuntime.intake.label")}
        note={t("deskRuntime.intake.hint")}
        value={intakeProcessId ?? NONE}
        choices={[
          { value: NONE, label: t("deskRuntime.intake.none") },
          ...intake.active.map((p) => ({ value: p.id, label: p.name })),
          ...(stuck ? [{ ...stuck, disabled: true }] : []),
        ]}
        onPick={(v) => {
          onChange({ sectorId, intakeProcessId: v === NONE ? null : v });
          setPicking(null);
        }}
        onBack={() => setPicking(null)}
      />
    );

  const sectorName =
    sectorId === null
      ? t("deskRuntime.sector.none")
      : (bound?.name ?? (sectorsQuery.isPending ? "" : t("bridges.sectorUnknown")));
  const intakeName =
    intakeProcessId === null
      ? t("deskRuntime.intake.none")
      : st.kind === "missing" || st.kind === "failed"
        ? t("deskRuntime.intake.missing")
        : (intake.bound?.name ?? "");

  return (
    <>
      <UI.Group>
        <UI.Row
          title={sectorName}
          leading={sectorId !== null ? <SectorTile sectorId={sectorId} /> : undefined}
          value={bound?.status === "paused" ? t("deskRuntime.sector.pausedValue") : undefined}
          trailing="chevron"
          onClick={() => setPicking("sector")}
        />
        <UI.Row
          kind="property"
          title={t("deskRuntime.intake.label")}
          value={sectorId === null ? t("deskRuntime.intake.needsSector") : intakeName}
          trailing="chevron"
          disabled={sectorId === null}
          onClick={() => setPicking("intake")}
        />
      </UI.Group>
      {sectorsQuery.isError && (
        <p className="bridges-note" data-tone="bad">
          {t("deskRuntime.sector.failed")}
        </p>
      )}
      {sectorId === null && (
        <p className="bridges-note" data-tone="warn">
          {t("deskRuntime.unbound.body")}
        </p>
      )}
      {bound?.status === "paused" && (
        <p className="bridges-note" data-tone="warn">
          {t("deskRuntime.sector.pausedNotice", { name: bound.name })}
        </p>
      )}
      {st.kind === "inactive" && (
        <p className="bridges-note" data-tone="warn">
          {t("deskRuntime.intake.inactiveNotice", { name: st.process.name, status: status(st.process) })}
        </p>
      )}
      {st.kind === "missing" && (
        <p className="bridges-note" data-tone="warn">
          {t("deskRuntime.intake.missingNotice")}
        </p>
      )}
      {st.kind === "failed" && (
        <p className="bridges-note" data-tone="warn">
          {t("deskRuntime.intake.failed")}
        </p>
      )}
    </>
  );
}
