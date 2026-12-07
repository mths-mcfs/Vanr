import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import {
  CoverageBar,
  coverageShares,
  DecisionRailCard,
  EffectScaleBar,
  type KillSwitchToggleProps,
  SectorBadge,
} from "../src/index.ts";
import { sectorCases } from "./sectorCases.tsx";

describe("sector and decision primitives render without warnings", () => {
  for (const c of sectorCases) {
    test(c.name, () => {
      const logged: string[] = [];
      const original = { error: console.error, warn: console.warn };
      console.error = (...args: unknown[]) => logged.push(args.map(String).join(" "));
      console.warn = (...args: unknown[]) => logged.push(args.map(String).join(" "));
      try {
        renderToString(c.element);
      } finally {
        Object.assign(console, original);
      }
      expect(logged).toEqual([]);
    });
  }
});

describe("coverage shares", () => {
  test.each([
    [
      { auto: 1, blocked: 1, gap: 1 },
      { auto: 34, blocked: 33, gap: 33 },
    ],
    [
      { auto: 31, blocked: 4, gap: 5 },
      { auto: 78, blocked: 10, gap: 12 },
    ],
    [
      { auto: 2, blocked: 0, gap: 0 },
      { auto: 100, blocked: 0, gap: 0 },
    ],
    [
      { auto: 0, blocked: 0, gap: 0 },
      { auto: 0, blocked: 0, gap: 0 },
    ],
    [
      { auto: -3, blocked: 1, gap: 0 },
      { auto: 0, blocked: 100, gap: 0 },
    ],
  ])("%o reads as %o", (counts, shares) => {
    expect(coverageShares(counts)).toEqual(shares);
  });

  test("the legend prints every share and the bar draws only the counted parts", () => {
    const html = renderToString(
      <CoverageBar
        counts={{ auto: 3, blocked: 0, gap: 1 }}
        label="Coverage"
        legend={{ auto: "Alone", blocked: "Blocked", gap: "Gap" }}
      />,
    );
    expect([...html.matchAll(/vr-coverage__share">(\d+)%/g)].map((m) => m[1])).toEqual(["75", "0", "25"]);
    expect([...html.matchAll(/vr-coverage__segment" data-kind="(\w+)"/g)].map((m) => m[1])).toEqual([
      "auto",
      "gap",
    ]);
    expect(html).toContain('<figure aria-label="Coverage"');
  });
});

test("the effect scale is a meter from K0 to K3 that lights the steps up to its class", () => {
  const html = renderToString(<EffectScaleBar effect="K2" label="Effect" description="Acts outside" />);
  expect(html).toContain('role="meter"');
  expect(html).toContain('aria-valuemin="0"');
  expect(html).toContain('aria-valuemax="3"');
  expect(html).toContain('aria-valuenow="2"');
  expect(html).toContain('aria-valuetext="K2 · Acts outside"');
  expect(html.match(/vr-effect__step" data-on="true"/g)).toHaveLength(3);
});

test("a paused sector badge trades its dot for the pause glyph and says it is paused", () => {
  const running = renderToString(<SectorBadge name="Finance" tone="teal" />);
  const paused = renderToString(<SectorBadge name="Finance" tone="teal" pausedLabel="Paused" />);
  expect(running).toContain("vr-sector__dot");
  expect(running).not.toContain("data-paused");
  expect(paused).not.toContain("vr-sector__dot");
  expect(paused).toContain("vr-sector__icon");
  expect(paused).toContain('<span class="vr-sector__state">Paused</span>');
});

test("a decision card is named by its title", () => {
  const html = renderToString(<DecisionRailCard title="Approve the payout" />);
  const labelledBy = html.match(/<article aria-labelledby="([^"]+)"/)?.[1];
  expect(labelledBy).toBeDefined();
  expect(html).toContain(`id="${labelledBy}">Approve the payout</div>`);
  expect(html).not.toContain("vr-decision-card__head");
  expect(html).not.toContain("vr-decision-card__actions");
});

test("a decision card names itself after a heading passed as its title", () => {
  const html = renderToString(<DecisionRailCard title={<h2>Approve the payout</h2>} />);
  const labelledBy = html.match(/<article aria-labelledby="([^"]+)"/)?.[1];
  expect(html).toContain(`id="${labelledBy}"><h2>Approve the payout</h2></div>`);
});

test("the kill switch takes no asChild, so its control is always its own button", () => {
  const takesAsChild: "asChild" extends keyof KillSwitchToggleProps ? true : false = false;
  expect(takesAsChild).toBe(false);
});
