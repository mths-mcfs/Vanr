// The sector and decision primitives, each in the states it renders differently. Shared by the
// render test and the hydration test.
import type { ReactElement } from "react";
import {
  Button,
  CoverageBar,
  DecisionRailCard,
  EffectScaleBar,
  KillSwitchToggle,
  SECTOR_TONES,
  SectorBadge,
} from "../src/index.ts";

const legend = { auto: "Settled alone", blocked: "Blocked by a rule", gap: "Knowledge gap" };
const stateLabels = { running: "Running", paused: "Paused" };

export const sectorCases: Array<{ name: string; element: ReactElement }> = [
  ...SECTOR_TONES.map((tone) => ({
    name: `SectorBadge ${tone}`,
    element: <SectorBadge name="Finance" tone={tone} />,
  })),
  { name: "SectorBadge paused", element: <SectorBadge name="Finance" tone="teal" pausedLabel="Paused" /> },
  {
    name: "CoverageBar",
    element: <CoverageBar counts={{ auto: 31, blocked: 4, gap: 5 }} label="Coverage" legend={legend} />,
  },
  {
    name: "CoverageBar empty",
    element: <CoverageBar counts={{ auto: 0, blocked: 0, gap: 0 }} label="Coverage" legend={legend} />,
  },
  ...(["K0", "K1", "K2", "K3"] as const).map((effect) => ({
    name: `EffectScaleBar ${effect}`,
    element: <EffectScaleBar effect={effect} label="Effect" description="Cannot be undone" />,
  })),
  {
    name: "DecisionRailCard",
    element: (
      <DecisionRailCard
        kind="Knowledge gap"
        meta={<SectorBadge name="Finance" tone="amber" />}
        title="Can we refund after 30 days?"
        actions={<Button size="sm">Decide</Button>}
      >
        No rule covers late refunds.
      </DecisionRailCard>
    ),
  },
  { name: "DecisionRailCard title only", element: <DecisionRailCard title="Approve the payout" /> },
  {
    name: "DecisionRailCard with a heading title",
    element: <DecisionRailCard kind={<h3>Approval</h3>} title={<h2>Approve the payout</h2>} />,
  },
  {
    name: "KillSwitchToggle running",
    element: <KillSwitchToggle label="Finance" paused={false} stateLabels={stateLabels} />,
  },
  {
    name: "KillSwitchToggle paused",
    element: <KillSwitchToggle label="Finance" paused stateLabels={stateLabels} />,
  },
  {
    name: "KillSwitchToggle disabled",
    element: <KillSwitchToggle label="Finance" paused={false} disabled stateLabels={stateLabels} />,
  },
];
