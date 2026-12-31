import type { DecisionBriefEvidence, DecisionItem } from "@vanr/contract";
import { Group, Row } from "@vanr/ui";
import type { ReactElement } from "react";
import { AppLink } from "../../app/navigation.tsx";
import { useLookup, useMessages } from "../../i18n/react.tsx";
import { isOpen, readBrief } from "./payload.ts";

function hasUnsafeHrefChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x5c) return true;
  }
  return false;
}

function safeHref(raw: string | null | undefined): { internal: boolean; href: string } | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed === "" || hasUnsafeHrefChar(trimmed)) return null;
  try {
    if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
      const parsed = new URL(trimmed, "https://vanr.invalid");
      if (parsed.origin !== "https://vanr.invalid" || parsed.pathname.startsWith("//")) return null;
      return { internal: true, href: `${parsed.pathname}${parsed.search}${parsed.hash}` };
    }
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" ? { internal: false, href: parsed.toString() } : null;
  } catch {
    return null;
  }
}

function evidenceLink(
  workspaceId: string,
  item: Pick<DecisionItem, "payload">,
  ev: DecisionBriefEvidence,
): ReactElement | undefined {
  const refId = typeof ev.refId === "string" && ev.refId !== "" ? ev.refId : null;
  if (refId !== null) {
    switch (ev.kind) {
      case "wiki_page":
        return <AppLink route="wikiPage" params={{ workspaceId, pageId: refId }} />;
      case "desk_conversation":
        return <AppLink route="deskConversation" params={{ workspaceId, conversationId: refId }} />;
      case "debate":
        return <AppLink route="debate" params={{ workspaceId, debateId: refId }} />;
      case "channel":
        return <AppLink route="channel" params={{ workspaceId, channelId: refId }} />;
      case "process_run": {
        const processId =
          typeof item.payload.processId === "string" && item.payload.processId !== ""
            ? item.payload.processId
            : null;
        return processId !== null ? (
          <AppLink route="processRun" params={{ workspaceId, processId, runId: refId }} />
        ) : (
          <AppLink route="processes" params={{ workspaceId }} />
        );
      }
    }
  }
  const safe = safeHref(ev.href);
  if (safe === null) return undefined;
  return safe.internal ? (
    <a href={safe.href}>{ev.label}</a>
  ) : (
    <a href={safe.href} target="_blank" rel="noopener noreferrer">
      {ev.label}
    </a>
  );
}

export function DecisionBriefCard({ workspaceId, item }: { workspaceId: string; item: DecisionItem }) {
  const t = useMessages("decisions");
  const lookup = useLookup("decisions");
  const brief = readBrief(item);
  if (brief === null) return null;

  const recommendationLabel =
    brief.recommendation === null
      ? null
      : (brief.options.find((option) => option.choice === brief.recommendation)?.label ??
        lookup(`preset.${brief.recommendation}`) ??
        brief.recommendation);

  const detailedOptions = brief.options.filter(
    (option) =>
      (typeof option.consequence === "string" && option.consequence !== "") || option.recommended === true,
  );
  const summary = item.summary.trim();
  const showWhyNow = brief.whyNow !== "" && brief.whyNow !== summary;
  const showIfIgnored = isOpen(item) && brief.ifIgnored !== "";
  if (
    !showWhyNow &&
    !showIfIgnored &&
    recommendationLabel === null &&
    detailedOptions.length === 0 &&
    brief.evidence.length === 0
  ) {
    return null;
  }

  return (
    <Group label={t("brief.title")} list={false}>
      {showWhyNow && (
        <Row
          kind="property"
          className="decision-fact"
          title={t("brief.whyNow")}
          value={<span className="decision-fact__value">{brief.whyNow}</span>}
        />
      )}
      {showIfIgnored && (
        <div className="decision-brief__risk">
          <span className="decision-brief__risk-label">{t("brief.ifIgnored")}</span>
          <p className="decision-brief__risk-text">{brief.ifIgnored}</p>
        </div>
      )}
      {recommendationLabel !== null && (
        <Row
          kind="property"
          className="decision-fact"
          title={t("brief.recommendation")}
          value={<span className="decision-fact__value">{recommendationLabel}</span>}
        />
      )}
      {detailedOptions.length > 0 && (
        <div className="decision-brief__section">
          <h3 className="decision-brief__heading">{t("brief.options")}</h3>
          <ul className="decision-brief__list">
            {detailedOptions.map((option) => (
              <li key={option.choice} className="decision-brief__option">
                <div className="decision-brief__option-head">
                  <span className="decision-brief__option-label">{option.label}</span>
                  {option.recommended === true && (
                    <span className="decision-brief__option-rec">{t("brief.recommended")}</span>
                  )}
                </div>
                {typeof option.consequence === "string" && option.consequence !== "" && (
                  <p className="decision-brief__option-consequence">{option.consequence}</p>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {brief.evidence.length > 0 && (
        <div className="decision-brief__section">
          <h3 className="decision-brief__heading">{t("brief.evidence")}</h3>
          {(() => {
            const seen = new Map<string, number>();
            return brief.evidence.map((ev) => {
              const base = `${ev.kind}:${ev.refId ?? ev.href ?? ev.label}`;
              const count = (seen.get(base) ?? 0) + 1;
              seen.set(base, count);
              const link = evidenceLink(workspaceId, item, ev);
              const excerpt =
                typeof ev.excerpt === "string" &&
                ev.excerpt !== "" &&
                ev.excerpt !== summary &&
                (!showWhyNow || ev.excerpt !== brief.whyNow)
                  ? ev.excerpt
                  : undefined;
              return (
                <Row
                  key={count === 1 ? base : `${base}#${count}`}
                  className="decision-brief__evidence"
                  title={ev.label}
                  {...(excerpt !== undefined && { detail: excerpt })}
                  {...(link !== undefined && { link })}
                />
              );
            });
          })()}
        </div>
      )}
    </Group>
  );
}
