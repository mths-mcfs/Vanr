import { useApiQuery } from "@vanr/client/react";
import { Button, Callout, Dialog, DialogContent, Field } from "@vanr/ui";
import { Suspense, useEffect, useId, useRef, useState } from "react";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import type { BaseEmbedRef } from "./BaseEmbed.tsx";

export type BasePickerDialogProps = {
  workspaceId: string;
  mode: "insert" | "edit";
  initial: BaseEmbedRef | null;
  editable: boolean;
  onSelect: (ref: BaseEmbedRef) => void;
  onClose: () => void;
};

export function BasePickerDialog(props: BasePickerDialogProps) {
  useEffect(() => {
    if (!props.editable) props.onClose();
  }, [props.editable, props.onClose]);

  if (!props.editable) return null;

  return (
    <Suspense fallback={null}>
      <BasePickerDialogContent {...props} />
    </Suspense>
  );
}

function BasePickerDialogContent({
  workspaceId,
  mode,
  initial,
  editable,
  onSelect,
  onClose,
}: BasePickerDialogProps) {
  const t = useMessages("wiki");
  const filesT = useMessages("files");
  const common = useMessages("common");
  const describe = useErrorMessage("files");
  const formId = useId();
  const baseSelectId = useId();
  const viewSelectId = useId();
  const submittedRef = useRef(false);

  const [selectedBaseId, setSelectedBaseId] = useState(initial?.baseId ?? "");
  const [selectedViewId, setSelectedViewId] = useState(initial?.viewId ?? "");
  const [missingNotice, setMissingNotice] = useState<"base" | "view" | null>(null);

  const bases = useApiQuery("listBases", { workspaceId }, { refetchOnMount: "always" });
  const basesReady = !bases.isPending && !bases.isFetching && !bases.isError;
  const availableBases = !bases.isError ? (bases.data ?? []) : [];
  const baseStillListed =
    basesReady && selectedBaseId !== "" && availableBases.some((each) => each.id === selectedBaseId);

  useEffect(() => {
    if (!basesReady) return;
    if (availableBases.length === 0) return;
    if (selectedBaseId !== "" && availableBases.some((each) => each.id === selectedBaseId)) return;
    if (mode === "insert") {
      const first = availableBases[0];
      if (first !== undefined) {
        setSelectedBaseId(first.id);
        setSelectedViewId("");
      }
      return;
    }
    if (selectedBaseId !== "") {
      setSelectedBaseId("");
      setSelectedViewId("");
      setMissingNotice("base");
    }
  }, [basesReady, availableBases, selectedBaseId, mode]);

  const baseDetail = useApiQuery(
    "getBase",
    { workspaceId, baseId: selectedBaseId },
    { enabled: selectedBaseId !== "" && !bases.isError, refetchOnMount: "always" },
  );

  const detailReady = !baseDetail.isPending && !baseDetail.isFetching && !baseDetail.isError;
  const loadedBase =
    basesReady && detailReady && baseStillListed && baseDetail.data?.id === selectedBaseId
      ? baseDetail.data
      : undefined;
  const views = loadedBase?.views ?? [];

  useEffect(() => {
    if (loadedBase === undefined) return;
    if (selectedViewId !== "" && loadedBase.views.some((each) => each.id === selectedViewId)) return;
    if (mode === "insert") {
      setSelectedViewId(loadedBase.views[0]?.id ?? "");
      return;
    }
    if (selectedViewId !== "") {
      setSelectedViewId("");
      setMissingNotice("view");
    } else if (
      initial !== null &&
      initial.baseId === loadedBase.id &&
      !loadedBase.views.some((each) => each.id === initial.viewId)
    ) {
      setMissingNotice("view");
    }
  }, [loadedBase, selectedViewId, mode, initial]);

  const canSubmit =
    editable &&
    basesReady &&
    detailReady &&
    baseStillListed &&
    selectedViewId !== "" &&
    loadedBase !== undefined &&
    views.some((each) => each.id === selectedViewId);

  const submit = () => {
    if (submittedRef.current || !canSubmit) return;
    submittedRef.current = true;
    onSelect({ baseId: selectedBaseId, viewId: selectedViewId });
    onClose();
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        size="sm"
        title={t("baseEmbed.pickerTitle")}
        closeLabel={common("action.close")}
        footer={
          <>
            <Button variant="quiet" onClick={onClose}>
              {t("baseEmbed.pickerCancel")}
            </Button>
            <Button variant="primary" type="submit" form={formId} disabled={!canSubmit}>
              {mode === "edit" ? t("baseEmbed.pickerSave") : t("baseEmbed.pickerConfirm")}
            </Button>
          </>
        }
      >
        <form
          id={formId}
          className="wiki-base-picker"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          {bases.isError ? (
            <Callout tone="danger" role="alert" title={t("baseEmbed.pickerLoadFailed")}>
              {describe(bases.error)}
            </Callout>
          ) : basesReady && availableBases.length === 0 ? (
            <p className="wiki-base-picker__note">{t("baseEmbed.pickerEmpty")}</p>
          ) : (
            <>
              {missingNotice === "base" && (
                <p className="wiki-base-picker__note" role="status">
                  {t("baseEmbed.pickerBaseMissing")}
                </p>
              )}
              <Field label={t("baseEmbed.pickerBase")} controlId={baseSelectId} required>
                <select
                  id={baseSelectId}
                  className="wiki-base-picker__select"
                  value={selectedBaseId}
                  disabled={!basesReady}
                  onChange={(event) => {
                    setSelectedBaseId(event.target.value);
                    setSelectedViewId("");
                    setMissingNotice(null);
                  }}
                >
                  <option value="">{t("baseEmbed.pickerBasePlaceholder")}</option>
                  {availableBases.map((each) => (
                    <option key={each.id} value={each.id}>
                      {each.title}
                    </option>
                  ))}
                </select>
              </Field>
              {selectedBaseId !== "" &&
                (baseDetail.isError ? (
                  <Callout tone="danger" role="alert" title={t("baseEmbed.pickerViewsFailed")}>
                    {describe(baseDetail.error)}
                  </Callout>
                ) : loadedBase !== undefined && views.length === 0 ? (
                  <p className="wiki-base-picker__note">{t("baseEmbed.pickerNoViews")}</p>
                ) : (
                  <>
                    {missingNotice === "view" && (
                      <p className="wiki-base-picker__note" role="status">
                        {t("baseEmbed.pickerViewMissing")}
                      </p>
                    )}
                    <Field label={t("baseEmbed.pickerView")} controlId={viewSelectId} required>
                      <select
                        id={viewSelectId}
                        className="wiki-base-picker__select"
                        value={selectedViewId}
                        disabled={loadedBase === undefined}
                        onChange={(event) => {
                          setSelectedViewId(event.target.value);
                          setMissingNotice(null);
                        }}
                      >
                        <option value="">{t("baseEmbed.pickerViewPlaceholder")}</option>
                        {views.map((view) => {
                          const typeLabel = filesT(`view.type.${view.type}`);
                          const trimmed = view.name.trim();
                          const label =
                            trimmed === "" || trimmed.toLowerCase() === typeLabel.toLowerCase()
                              ? typeLabel
                              : `${trimmed} (${typeLabel})`;
                          return (
                            <option key={view.id} value={view.id}>
                              {label}
                            </option>
                          );
                        })}
                      </select>
                    </Field>
                  </>
                ))}
            </>
          )}
        </form>
      </DialogContent>
    </Dialog>
  );
}
