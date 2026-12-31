import { type KeyPrefix, useApiMutation } from "@vanr/client/react";
import type { DecisionItem } from "@vanr/contract";
import { Button, Input, Select, SelectItem, useToast } from "@vanr/ui";
import { useEffect, useMemo, useState } from "react";
import { useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { type Preset, presetAction, presetsOf } from "./kinds.tsx";
import { CHOICE_MAX, MAX_BATCH_SELECTION, readPayload } from "./payload.ts";

export type BatchFeedback = { tone: "success" | "decision" | "danger"; text: string };
const DROP_FAILED_CODES = new Set(["stale", "decision.already_resolved", "not_found"]);

function optionsForBatch(item: DecisionItem, t: ReturnType<typeof useMessages<"decisions">>) {
  const presets = presetsOf(item);
  if (presets !== null && presets.length > 0) {
    return {
      options: presets.map((preset: Preset) => ({ value: preset, label: t(presetAction(preset)) })),
      takesFree: false,
    };
  }
  const view = readPayload(item);
  if (view.kind === "process_ask" && view.options.length > 0 && !view.allowFreeText) {
    return {
      options: view.options
        .filter((opt) => opt !== "dismiss")
        .map((opt) => ({
          value: opt,
          label:
            opt === "retry_all"
              ? t("act.retry_all")
              : opt === "inspect_manually"
                ? t("act.inspect_manually")
                : opt,
        })),
      takesFree: false,
    };
  }
  return { options: [] as { value: string; label: string }[], takesFree: true };
}

export function BatchBar({
  workspaceId,
  selected,
  feedback,
  onClear,
  onDone,
}: {
  workspaceId: string;
  selected: readonly DecisionItem[];
  feedback: BatchFeedback | null;
  onClear: () => void;
  onDone: (resolvedIds: readonly string[], nextFeedback: BatchFeedback | null) => void;
}) {
  const t = useMessages("decisions");
  const describe = useErrorMessage("decisions");
  const toast = useToast();
  const first = selected[0];
  const { options, takesFree } = useMemo(
    () => (first === undefined ? { options: [], takesFree: false } : optionsForBatch(first, t)),
    [first, t],
  );
  const firstValue = options[0]?.value ?? "";
  const [choice, setChoice] = useState(firstValue);
  const [freeText, setFreeText] = useState("");
  const [errorText, setErrorText] = useState<string | null>(null);

  const clearAll = () => {
    setFreeText("");
    setErrorText(null);
    onClear();
  };

  useEffect(() => {
    setChoice(firstValue);
    setErrorText(null);
  }, [firstValue]);

  useEffect(() => {
    if (selected.length === 0) {
      setFreeText("");
      setErrorText(null);
    }
  }, [selected.length]);

  const invalidates = (): KeyPrefix[] => [
    { method: "listDecisions", args: { workspaceId } },
    { method: "getActionableDecisionSummary", args: { workspaceId } },
    { method: "getDecisionCoverage", args: { workspaceId } },
    { method: "listSectorSummaries", args: { workspaceId } },
    ...selected.map((item) => ({
      method: "getDecision" as const,
      args: { workspaceId, decisionId: item.id },
    })),
  ];

  const batch = useApiMutation("batchResolveDecisions", { invalidates });
  const shown = errorText !== null ? { tone: "danger" as const, text: errorText } : feedback;

  if (selected.length === 0 && shown === null) return null;

  const submit = (outcome: "resolved" | "dismissed") => {
    const picked = outcome === "dismissed" ? "dismiss" : takesFree ? freeText.trim() : choice.trim();
    if (outcome === "resolved" && picked === "") {
      setErrorText(t("answer.choice.missing"));
      return;
    }
    setErrorText(null);
    batch.mutate(
      {
        workspaceId,
        body: {
          items: selected.map((item) => ({ id: item.id, updatedAt: item.updatedAt })),
          outcome,
          choice: picked,
        },
      },
      {
        onSuccess: (result) => {
          const resolvedIds = result.resolved.map((item) => item.id);
          const staleCount = result.failed.filter((entry) => entry.code === "stale").length;
          const dropped = result.failed.filter((entry) => DROP_FAILED_CODES.has(entry.code));
          const dropIds = [...new Set([...resolvedIds, ...dropped.map((entry) => entry.id)])];
          if (result.failed.length === 0) {
            const msg = t(outcome === "dismissed" ? "batch.result.dismissed" : "batch.result.resolved", {
              count: resolvedIds.length,
            });
            toast.push({ tone: "success", title: msg });
            setFreeText("");
            onDone(dropIds, { tone: "success", text: msg });
            return;
          }
          const summary =
            resolvedIds.length > 0
              ? t("batch.result.partial", { resolved: resolvedIds.length, failed: result.failed.length })
              : t("batch.result.failed", { count: result.failed.length });
          const text =
            staleCount > 0 ? `${summary} ${t("batch.result.stale", { count: staleCount })}` : summary;
          onDone(dropIds, { tone: staleCount > 0 ? "decision" : "danger", text });
        },
        onError: (err) => setErrorText(describe(err)),
      },
    );
  };

  return (
    <section className="decisions-batch" aria-label={t("batch.region")}>
      {selected.length > 0 && (
        <>
          <div className="decisions-batch__head">
            <span className="decisions-batch__count">
              {selected.length === 1
                ? t("batch.selected.one")
                : t("batch.selected.many", { count: selected.length })}
              {first !== undefined && <> · {t(`kind.${first.kind}`)}</>}
            </span>
            <Button variant="quiet" size="sm" disabled={batch.isPending} onClick={clearAll}>
              {t("batch.clear")}
            </Button>
          </div>
          <div className="decisions-batch__controls">
            {takesFree ? (
              <Input
                aria-label={t("batch.choice")}
                placeholder={t("answer.free.placeholder")}
                value={freeText}
                maxLength={CHOICE_MAX}
                disabled={batch.isPending}
                onChange={(event) => setFreeText(event.target.value)}
              />
            ) : (
              options.length > 0 && (
                <Select
                  aria-label={t("batch.choice")}
                  value={choice}
                  onValueChange={setChoice}
                  disabled={batch.isPending}
                >
                  {options.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value}>
                      {opt.label}
                    </SelectItem>
                  ))}
                </Select>
              )
            )}
            {(takesFree || options.length > 0) && (
              <Button variant="primary" loading={batch.isPending} onClick={() => submit("resolved")}>
                {t("batch.apply")}
              </Button>
            )}
            <Button variant="quiet" disabled={batch.isPending} onClick={() => submit("dismissed")}>
              {t("batch.dismiss")}
            </Button>
          </div>
        </>
      )}
      {selected.length >= MAX_BATCH_SELECTION && (
        <p className="decisions-batch__feedback" data-tone="decision" role="status">
          {t("batch.limitReached", { max: MAX_BATCH_SELECTION })}
        </p>
      )}
      {shown !== null && (
        <p
          className="decisions-batch__feedback"
          data-tone={shown.tone}
          role={shown.tone === "success" ? "status" : "alert"}
        >
          {shown.text}
        </p>
      )}
    </section>
  );
}
