import type { ReactNode } from "react";
import type { Copy } from "./copy/index.ts";

export function Section({
  id,
  t,
  children,
}: {
  id: keyof Copy["sectionHeads"];
  t: Copy;
  children: ReactNode;
}) {
  const section = t.sectionHeads[id];
  return (
    <section className="g-section" id={id} aria-labelledby={`${id}-title`}>
      <div className="g-section__head">
        <h2 id={`${id}-title`}>{section.title}</h2>
        <p>{section.note}</p>
      </div>
      <div className="g-section__body">{children}</div>
    </section>
  );
}
