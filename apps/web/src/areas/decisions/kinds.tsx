// What each kind of item shows about itself before the answer: why a gap opened, what a process asks, the
// debate's synthesis and strongest objection, the fact that contradicts a page, the pages a promotion
// conflicts with, why a desk conversation came to a person. An approval shows its effect (Approval.tsx).
import type { DecisionItem } from "@vanr/contract";
import { Callout, Chip } from "@vanr/ui";
import { useMessages } from "../../i18n/react.tsx";
import type { KindView } from "./payload.ts";
import { type Sectors, SectorTag } from "./shared.tsx";

/** The answers some kinds offer instead of free text. The value sent is the key. */
export const PRESETS = {
  cross_sector_debate: ["accept_synthesis", "uphold_objection"],
  premise_challenged: ["update_page", "keep_page"],
  wiki_promote_conflict: ["promote", "revise"],
  desk_handoff: ["taken"],
} as const;

/** A process step's gap or objection: the step goes on only on a yes, so the person approves or rejects. */
const STEP_PRESETS = ["approve", "reject"] as const;

type PresetKind = keyof typeof PRESETS;
export type Preset = (typeof PRESETS)[PresetKind][number] | (typeof STEP_PRESETS)[number];
const hasPresets = (kind: DecisionItem["kind"]): kind is PresetKind => Object.hasOwn(PRESETS, kind);
export const presetsOf = (item: Pick<DecisionItem, "kind" | "subjectKind">): readonly Preset[] | null =>
  item.subjectKind === "process_step" &&
  (item.kind === "knowledge_gap" || item.kind === "cross_sector_debate")
    ? STEP_PRESETS
    : hasPresets(item.kind)
      ? PRESETS[item.kind]
      : null;

/** The kinds whose context already shows the item's summary (as the synthesis, the fact, the reason). */
export const contextShowsSummary = (kind: DecisionItem["kind"]) =>
  kind === "cross_sector_debate" || kind === "premise_challenged" || kind === "desk_handoff";

/** Writing a rule down applies to every kind a person answers, except handing a conversation back. */
export const capturesKnowledge = (kind: DecisionItem["kind"]) =>
  kind !== "action_approval" && kind !== "desk_handoff";

export function KindContext({
  item,
  view,
  sectors,
}: {
  item: DecisionItem;
  view: KindView;
  sectors: Sectors;
}) {
  const t = useMessages("decisions");
  switch (view.kind) {
    case "action_approval":
      return null;
    case "knowledge_gap":
      return (
        <Callout tone="decision" title={view.gap === null ? t("gap.title") : t(`gap.${view.gap}`)}>
          {t("gap.body")}
        </Callout>
      );
    case "process_ask":
      return (
        <p className="decision-section__text">
          {view.attempt !== null && view.attempt > 1
            ? t("ask.retry", { attempt: view.attempt })
            : t("ask.body")}
        </p>
      );
    case "cross_sector_debate":
      return (
        <section className="decision-section" aria-label={t("debate.title")}>
          <h2 className="decision-section__title">{t("debate.title")}</h2>
          {item.summary !== "" && (
            <>
              <h3 className="decision-section__label">{t("debate.synthesis")}</h3>
              <p className="decision-section__text">{item.summary}</p>
            </>
          )}
          {view.objection !== "" && (
            <Callout tone="warning" title={t("debate.objection")}>
              {view.objection}
            </Callout>
          )}
          {view.sectors.length > 0 && (
            <>
              <h3 className="decision-section__label">{t("debate.sectors")}</h3>
              <div className="decision-sectors">
                {view.sectors.map((sectorId) =>
                  sectors.byId(sectorId) === undefined ? (
                    <Chip key={sectorId}>{sectorId}</Chip>
                  ) : (
                    <SectorTag key={sectorId} sectors={sectors} sectorId={sectorId} />
                  ),
                )}
              </div>
            </>
          )}
        </section>
      );
    case "premise_challenged":
      return (
        <Callout tone="warning" title={t("premise.title")}>
          {item.summary === "" ? t("premise.body") : item.summary}
        </Callout>
      );
    case "wiki_promote_conflict":
      return (
        <section className="decision-section" aria-label={t("promote.title")}>
          <h2 className="decision-section__title">{t("promote.title")}</h2>
          {view.version !== null && (
            <p className="decision-section__text">{t("promote.version", { version: view.version })}</p>
          )}
          {view.conflicts.length === 0 ? (
            <p className="decision-section__text">{t("promote.hidden")}</p>
          ) : (
            <ul className="decision-conflicts">
              {view.conflicts.map((conflict) => (
                <li key={conflict.pageId}>
                  <strong>{conflict.title}</strong>
                  {conflict.reason !== "" && <span>{conflict.reason}</span>}
                </li>
              ))}
            </ul>
          )}
        </section>
      );
    case "desk_handoff":
      return (
        <Callout tone="decision" title={t("handoff.title")}>
          {item.summary === "" ? t("handoff.body") : item.summary}
        </Callout>
      );
  }
}
