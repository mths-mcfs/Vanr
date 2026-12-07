import type { ComponentPropsWithRef } from "react";
import { cx } from "../internal/cx.ts";

/** auto: settled without a person. blocked: stopped by a rule. gap: no knowledge to settle it. */
export type CoverageKind = "auto" | "blocked" | "gap";

export const COVERAGE_KINDS: readonly CoverageKind[] = ["auto", "blocked", "gap"];

export type CoverageBarProps = Omit<ComponentPropsWithRef<"figure">, "children"> & {
  counts: Record<CoverageKind, number>;
  /** Accessible name of the whole bar: "Knowledge coverage, last 7 days". */
  label: string;
  /** The legend word of each part, in the interface language. */
  legend: Record<CoverageKind, string>;
};

/** Whole percentages that add up to 100 (largest remainder), or all 0 when nothing was counted. */
export function coverageShares(counts: Record<CoverageKind, number>): Record<CoverageKind, number> {
  const total = COVERAGE_KINDS.reduce((sum, kind) => sum + Math.max(0, counts[kind]), 0);
  const shares = { auto: 0, blocked: 0, gap: 0 };
  if (total === 0) return shares;
  const exact = COVERAGE_KINDS.map((kind) => ({ kind, value: (Math.max(0, counts[kind]) * 100) / total }));
  for (const { kind, value } of exact) shares[kind] = Math.floor(value);
  let left = 100 - COVERAGE_KINDS.reduce((sum, kind) => sum + shares[kind], 0);
  for (const { kind } of [...exact].sort((a, b) => (b.value % 1) - (a.value % 1))) {
    if (left === 0) break;
    shares[kind] += 1;
    left -= 1;
  }
  return shares;
}

export function CoverageBar({ counts, label, legend, className, ...props }: CoverageBarProps) {
  const shares = coverageShares(counts);
  return (
    <figure {...props} aria-label={label} className={cx("vr-coverage", className)}>
      <div className="vr-coverage__track" aria-hidden="true">
        {COVERAGE_KINDS.filter((kind) => counts[kind] > 0).map((kind) => (
          <span
            key={kind}
            className="vr-coverage__segment"
            data-kind={kind}
            style={{ flexGrow: counts[kind] }}
          />
        ))}
      </div>
      <ul className="vr-coverage__legend">
        {COVERAGE_KINDS.map((kind) => (
          <li key={kind} className="vr-coverage__item">
            <span className="vr-coverage__swatch" data-kind={kind} aria-hidden="true" />
            <span>{legend[kind]}</span>
            <span className="vr-coverage__share">{`${shares[kind]}%`}</span>
          </li>
        ))}
      </ul>
    </figure>
  );
}
