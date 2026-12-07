import {
  Button,
  CoverageBar,
  DecisionRailCard,
  EffectScaleBar,
  KillSwitchToggle,
  SECTOR_TONES,
  SectorBadge,
} from "@vanr/ui";
import { useState } from "react";
import type { Copy } from "./copy/index.ts";
import { Section } from "./Section.tsx";

const EFFECTS = ["K0", "K1", "K2", "K3"] as const;

export function SectorsSection({ t }: { t: Copy }) {
  const s = t.sectorSamples;
  const [paused, setPaused] = useState(false);
  const killSwitchLabels = { running: s.killSwitch.running, paused: s.killSwitch.paused };
  return (
    <Section id="sectors" t={t}>
      <div className="g-row">
        {SECTOR_TONES.map((tone) => (
          <SectorBadge key={tone} name={s.names[tone]} tone={tone} />
        ))}
        <SectorBadge name={s.names.clay} tone="clay" pausedLabel={s.pausedLabel} />
      </div>
      <div className="g-grid">
        <div className="g-stack">
          <CoverageBar
            counts={{ auto: 31, blocked: 4, gap: 5 }}
            label={s.coverageLabel}
            legend={s.coverageLegend}
          />
          <CoverageBar
            counts={{ auto: 0, blocked: 0, gap: 0 }}
            label={s.coverageLabel}
            legend={s.coverageLegend}
          />
        </div>
        <div className="g-stack">
          {EFFECTS.map((effect) => (
            <EffectScaleBar
              key={effect}
              effect={effect}
              label={s.effectLabel}
              description={s.effectMeanings[effect]}
            />
          ))}
        </div>
      </div>
      <div className="g-grid">
        <DecisionRailCard
          kind={s.decision.kind}
          meta={<SectorBadge name={s.names.cobalt} tone="cobalt" />}
          title={s.decision.title}
          actions={
            <>
              <Button size="sm" variant="primary">
                {s.decision.decideButton}
              </Button>
              <Button size="sm" variant="ghost">
                {s.decision.deferButton}
              </Button>
            </>
          }
        >
          {s.decision.body}
        </DecisionRailCard>
        <DecisionRailCard
          kind={s.decision.approvalKind}
          meta={<EffectScaleBar effect="K3" label={s.effectLabel} description={s.effectMeanings.K3} />}
          title={s.decision.approvalTitle}
          actions={
            <Button size="sm" variant="primary">
              {s.decision.approveButton}
            </Button>
          }
        />
      </div>
      <div className="g-row">
        <KillSwitchToggle
          label={s.killSwitch.label}
          paused={paused}
          onPausedChange={setPaused}
          stateLabels={killSwitchLabels}
        />
        <KillSwitchToggle label={s.killSwitch.lockedLabel} paused disabled stateLabels={killSwitchLabels} />
      </div>
    </Section>
  );
}
