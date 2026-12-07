import { type ComponentPropsWithRef, type ReactNode, useId } from "react";
import { cx } from "../internal/cx.ts";

export type DecisionRailCardProps = Omit<ComponentPropsWithRef<"article">, "title"> & {
  title: ReactNode;
  /** The kind of decision, above the title: "Knowledge gap". */
  kind?: ReactNode;
  /** Context beside the kind: a SectorBadge, an EffectScaleBar, an age. */
  meta?: ReactNode;
  /** The action bar: the buttons that settle the decision. */
  actions?: ReactNode;
};

/** One item waiting on a person, marked by the decision rail on its leading edge. */
export function DecisionRailCard({
  title,
  kind,
  meta,
  actions,
  children,
  className,
  ...props
}: DecisionRailCardProps) {
  const titleId = `${useId()}-title`;
  return (
    <article {...props} aria-labelledby={titleId} className={cx("vr-decision-card", className)}>
      <span className="vr-decision-card__rail" aria-hidden="true" />
      {(kind !== undefined || meta !== undefined) && (
        <div className="vr-decision-card__head">
          {kind !== undefined && <div className="vr-decision-card__kind">{kind}</div>}
          {meta !== undefined && <div className="vr-decision-card__meta">{meta}</div>}
        </div>
      )}
      <div className="vr-decision-card__title" id={titleId}>
        {title}
      </div>
      {children !== undefined && <div className="vr-decision-card__body">{children}</div>}
      {actions !== undefined && <div className="vr-decision-card__actions">{actions}</div>}
    </article>
  );
}
