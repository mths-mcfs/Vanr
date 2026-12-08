// One item as the queue lists it: its kind, sector, effect and timing above, its title as the way into
// its page, and its summary. A closed item says how it ended.
import type { DecisionItem } from "@vanr/contract";
import { Chip, DecisionRailCard } from "@vanr/ui";
import { AppLink } from "../../app/navigation.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { EffectTag, ItemTiming, type Sectors, SectorTag, useUrgency } from "./shared.tsx";

export function ItemCard({
  workspaceId,
  item,
  sectors,
}: {
  workspaceId: string;
  item: DecisionItem;
  sectors: Sectors;
}) {
  const t = useMessages("decisions");
  const urgency = useUrgency()(item);
  return (
    <DecisionRailCard
      className="decision-card"
      data-status={item.status}
      data-urgency={urgency ?? undefined}
      kind={t(`kind.${item.kind}`)}
      meta={
        <>
          <SectorTag sectors={sectors} sectorId={item.sectorId} />
          <EffectTag effect={item.effect} />
          {item.status !== "pending" && <Chip>{t(`status.${item.status}`)}</Chip>}
        </>
      }
      title={
        <AppLink
          route="decision"
          params={{ workspaceId, decisionId: item.id }}
          className="decision-card__link"
        >
          {item.title}
        </AppLink>
      }
    >
      {item.summary !== "" && <p className="decision-card__summary">{item.summary}</p>}
      <ItemTiming item={item} />
    </DecisionRailCard>
  );
}
