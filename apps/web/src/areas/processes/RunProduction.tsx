import type { ProcessArtifactRef } from "@vanr/contract";
import { Callout, Group, Row } from "@vanr/ui";
import { useMessages } from "../../i18n/react.tsx";
import {
  PROCESS_ARTIFACT_KINDS,
  type ProcessArtifactKind,
  type ProcessStep,
  type ResolvedCustomerReturn,
} from "./spec.ts";

export interface ParsedDeliverableItem {
  key: string;
  kind: ProcessArtifactKind;
  title: string;
  required: boolean;
  produced: boolean;
  artifacts: ProcessArtifactRef[];
}

export interface ParsedDeliverablesSummary {
  complete: boolean;
  producedCount: number;
  requiredCount: number;
  missingRequired: string[];
  items: ParsedDeliverableItem[];
}

const ARTIFACT_KIND_SET = new Set<string>(PROCESS_ARTIFACT_KINDS);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const nonEmpty = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== "" ? value : null;

function parseArtifactList(raw: unknown): ProcessArtifactRef[] {
  if (!Array.isArray(raw)) return [];
  const items: ProcessArtifactRef[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const id = nonEmpty(entry.id);
    const artifactId = nonEmpty(entry.artifactId);
    const stepId = nonEmpty(entry.stepId);
    const kind =
      typeof entry.artifactKind === "string" && ARTIFACT_KIND_SET.has(entry.artifactKind)
        ? (entry.artifactKind as ProcessArtifactKind)
        : null;
    if (id === null || artifactId === null || stepId === null || kind === null) continue;
    if (typeof entry.untrusted !== "boolean") continue;
    items.push({
      id,
      artifactId,
      artifactKind: kind,
      stepId,
      untrusted: entry.untrusted,
      createdAt: typeof entry.createdAt === "string" ? entry.createdAt : "",
      processRunId: typeof entry.processRunId === "string" ? entry.processRunId : "",
      sectorId: typeof entry.sectorId === "string" ? entry.sectorId : "",
    });
  }
  return items;
}

export function parseRunArtifacts(output: Record<string, unknown> | null): ProcessArtifactRef[] {
  if (!isRecord(output)) return [];
  return parseArtifactList(output.artifacts);
}

export function parseRunDeliverables(
  output: Record<string, unknown> | null,
): ParsedDeliverablesSummary | null {
  if (!isRecord(output) || !isRecord(output.deliverables)) return null;
  const raw = output.deliverables;
  if (
    typeof raw.complete !== "boolean" ||
    typeof raw.producedCount !== "number" ||
    typeof raw.requiredCount !== "number" ||
    !Array.isArray(raw.missingRequired) ||
    !Array.isArray(raw.items)
  ) {
    return null;
  }
  const missingRequired = raw.missingRequired.filter((item): item is string => typeof item === "string");
  const items: ParsedDeliverableItem[] = [];
  for (const entry of raw.items) {
    if (!isRecord(entry)) continue;
    const key = nonEmpty(entry.key);
    const title = nonEmpty(entry.title);
    const kind =
      typeof entry.kind === "string" && ARTIFACT_KIND_SET.has(entry.kind)
        ? (entry.kind as ProcessArtifactKind)
        : null;
    if (
      key === null ||
      title === null ||
      kind === null ||
      typeof entry.required !== "boolean" ||
      typeof entry.produced !== "boolean"
    ) {
      continue;
    }
    items.push({
      key,
      kind,
      title,
      required: entry.required,
      produced: entry.produced,
      artifacts: parseArtifactList(entry.artifacts),
    });
  }
  return {
    complete: raw.complete,
    producedCount: raw.producedCount,
    requiredCount: raw.requiredCount,
    missingRequired,
    items,
  };
}

export function parseRunCustomerReturn(
  output: Record<string, unknown> | null,
): ResolvedCustomerReturn | null {
  if (!isRecord(output) || !isRecord(output.customerReturn)) return null;
  const raw = output.customerReturn;
  if (raw.kind === "none") {
    const reason = nonEmpty(raw.reason);
    return reason === null ? { kind: "none" } : { kind: "none", reason };
  }
  if (raw.kind === "reply") {
    const text = nonEmpty(raw.text);
    return text === null ? null : { kind: "reply", text };
  }
  if (raw.kind === "handoff") {
    const reason = nonEmpty(raw.reason);
    if (reason === null) return null;
    const summary = nonEmpty(raw.summary);
    return summary === null ? { kind: "handoff", reason } : { kind: "handoff", reason, summary };
  }
  return null;
}

export function RunProduction({
  output,
  stepOf,
}: {
  output: Record<string, unknown> | null;
  stepOf: (id: string) => ProcessStep | undefined;
}) {
  const t = useMessages("processes");
  const artifacts = parseRunArtifacts(output);
  const deliverables = parseRunDeliverables(output);
  const customerReturn = parseRunCustomerReturn(output);

  if (artifacts.length === 0 && deliverables === null && customerReturn === null) return null;

  const hasUntrusted = artifacts.some((artifact) => artifact.untrusted);
  const stepLabel = (stepId: string) => stepOf(stepId)?.title ?? stepId;

  return (
    <>
      {customerReturn !== null && (
        <Group label={t("run.customerReturn.title")} list={false}>
          <Row
            kind="property"
            title={t("run.customerReturn.outcome")}
            value={t(`customerReturn.kind.${customerReturn.kind}`)}
            valueTone={customerReturn.kind === "handoff" ? "decision" : "strong"}
          />
          {customerReturn.kind === "reply" && (
            <Row
              kind="property"
              title={t("run.customerReturn.text")}
              value={customerReturn.text}
              className="process-run__why"
            />
          )}
          {customerReturn.kind === "none" && customerReturn.reason !== undefined && (
            <Row
              kind="property"
              title={t("run.customerReturn.reason")}
              value={customerReturn.reason}
              className="process-run__why"
            />
          )}
          {customerReturn.kind === "handoff" && (
            <>
              <Row
                kind="property"
                title={t("run.customerReturn.reason")}
                value={customerReturn.reason}
                className="process-run__why"
              />
              {customerReturn.summary !== undefined && (
                <Row
                  kind="property"
                  title={t("run.customerReturn.summary")}
                  value={customerReturn.summary}
                  className="process-run__why"
                />
              )}
            </>
          )}
        </Group>
      )}

      {deliverables !== null && (
        <Group label={t("run.deliverables.title")} list={false}>
          <Row
            kind="property"
            title={t("run.deliverables.progress")}
            detail={
              deliverables.complete
                ? t("run.deliverables.complete")
                : t("run.deliverables.missingRequired", {
                    keys: deliverables.missingRequired
                      .map((key) => deliverables.items.find((item) => item.key === key)?.title ?? key)
                      .join(", "),
                  })
            }
            value={t("run.deliverables.counts", {
              produced: deliverables.producedCount,
              total: deliverables.items.length,
            })}
            valueTone={deliverables.complete ? "strong" : "decision"}
          />
          <ul className="processes__step-rows" aria-label={t("run.deliverables.list")}>
            {deliverables.items.map((item) => {
              const artifactIds = item.artifacts.map((artifact) => artifact.artifactId).join(", ");
              const itemUntrusted = item.artifacts.some((artifact) => artifact.untrusted);
              const detail =
                artifactIds !== ""
                  ? t("run.deliverables.itemWithArtifacts", {
                      kind: t(`artifactKind.${item.kind}`),
                      artifacts: artifactIds,
                    })
                  : t(`artifactKind.${item.kind}`);
              const status = item.produced
                ? itemUntrusted
                  ? t("run.deliverables.producedUntrusted")
                  : t("run.deliverables.produced")
                : item.required
                  ? t("run.deliverables.missing")
                  : t("run.deliverables.optionalMissing");
              return (
                <li key={item.key}>
                  <Row
                    title={item.title}
                    detail={detail}
                    value={status}
                    valueTone={
                      !item.produced && item.required ? "decision" : itemUntrusted ? "decision" : "muted"
                    }
                    className="process-run__line"
                  />
                </li>
              );
            })}
          </ul>
        </Group>
      )}

      {artifacts.length > 0 && (
        <Group label={t("run.artifacts.title")} list={false}>
          {hasUntrusted && (
            <div className="processes__field-row">
              <Callout tone="warning" role="status">
                {t("run.artifacts.untrustedNote")}
              </Callout>
            </div>
          )}
          <ul className="processes__step-rows" aria-label={t("run.artifacts.list")}>
            {artifacts.map((artifact) => (
              <li key={artifact.id}>
                <Row
                  title={t("run.artifacts.rowTitle", {
                    kind: t(`artifactKind.${artifact.artifactKind}`),
                    id: artifact.artifactId,
                  })}
                  detail={t("run.artifacts.fromStep", { step: stepLabel(artifact.stepId) })}
                  value={artifact.untrusted ? t("run.artifacts.untrusted") : t("run.artifacts.trusted")}
                  valueTone={artifact.untrusted ? "decision" : "muted"}
                  className="process-run__line"
                />
              </li>
            ))}
          </ul>
        </Group>
      )}
    </>
  );
}
