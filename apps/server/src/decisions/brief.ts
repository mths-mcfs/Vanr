import type { DecisionBrief, DecisionBriefEvidence, DecisionBriefOption } from "@vanr/contract";

function cleanText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeOption(raw: DecisionBriefOption): DecisionBriefOption | null {
  const choice = cleanText(raw.choice);
  if (!choice) return null;
  const label = cleanText(raw.label) ?? choice;
  const consequence = cleanText(raw.consequence);
  return {
    choice,
    label,
    ...(consequence ? { consequence } : {}),
    ...(raw.recommended === true ? { recommended: true } : {}),
  };
}

function normalizeEvidence(raw: DecisionBriefEvidence): DecisionBriefEvidence | null {
  const kind = cleanText(raw.kind);
  const label = cleanText(raw.label);
  if (!kind || !label) return null;
  const refId = cleanText(raw.refId);
  const href = cleanText(raw.href);
  const excerpt = cleanText(raw.excerpt);
  return {
    kind,
    label,
    ...(refId ? { refId } : {}),
    ...(href ? { href } : {}),
    ...(excerpt ? { excerpt } : {}),
  };
}

function pickList<T>(overrideList: T[] | undefined, defaultList: T[], normalize: (item: T) => T | null): T[] {
  if (Array.isArray(overrideList)) {
    const cleaned = overrideList.map(normalize).filter((item): item is T => item !== null);
    if (cleaned.length > 0) return cleaned;
  }
  return defaultList.map(normalize).filter((item): item is T => item !== null);
}

export function buildDecisionBrief(
  defaults: DecisionBrief,
  override?: Partial<DecisionBrief> | null,
): DecisionBrief {
  const rawOptions = pickList(override?.options, defaults.options, normalizeOption);
  const recommendation =
    override?.recommendation === null
      ? null
      : (cleanText(override?.recommendation) ??
        cleanText(defaults.recommendation) ??
        rawOptions.find((option) => option.recommended === true)?.choice ??
        null);
  const options = rawOptions.map(({ recommended: _, ...option }) =>
    recommendation !== null && option.choice === recommendation ? { ...option, recommended: true } : option,
  );
  return {
    question: cleanText(override?.question) ?? defaults.question.trim(),
    whyNow: cleanText(override?.whyNow) ?? defaults.whyNow.trim(),
    ifIgnored: cleanText(override?.ifIgnored) ?? defaults.ifIgnored.trim(),
    options,
    recommendation,
    evidence: pickList(override?.evidence, defaults.evidence, normalizeEvidence),
  };
}
