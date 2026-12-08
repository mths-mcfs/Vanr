// The page as it is against the page as the decision would write it, line by line, before anything is
// sent. A new page reads as all added.
import { useMemo } from "react";
import { useMessages } from "../../i18n/react.tsx";
import { diffLines, diffStats } from "./diff.ts";

export function WikiDiff({ before, after }: { before: string; after: string }) {
  const t = useMessages("decisions");
  const lines = useMemo(() => diffLines(before, after), [before, after]);
  const stats = diffStats(lines);
  const label = t("wiki.diff");
  return (
    <figure className="decision-diff" aria-label={label}>
      <figcaption className="decision-diff__head">
        <span>{label}</span>
        <span className="decision-diff__stats">{t("wiki.diff.stats", stats)}</span>
      </figcaption>
      {stats.added + stats.removed === 0 ? (
        <p className="decision-diff__none">{t("wiki.diff.none")}</p>
      ) : (
        <ol className="decision-diff__lines">
          {lines.map((line, index) => (
            // A line has no identity besides its place: the same text can repeat.
            // biome-ignore lint/suspicious/noArrayIndexKey: the diff is recomputed whole on every edit.
            <li key={index} className="decision-diff__line" data-kind={line.kind}>
              <span className="decision-diff__mark" aria-hidden="true">
                {line.kind === "add" ? "+" : line.kind === "del" ? "−" : " "}
              </span>
              <span className="vr-visually-hidden">
                {line.kind === "same" ? "" : t(`wiki.diff.${line.kind}`)}
              </span>
              <span className="decision-diff__text">{line.text === "" ? " " : line.text}</span>
            </li>
          ))}
        </ol>
      )}
    </figure>
  );
}
