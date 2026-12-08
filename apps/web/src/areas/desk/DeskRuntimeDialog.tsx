import { isApiError } from "@vanr/client";
import { useApiMutation } from "@vanr/client/react";
import type * as T from "@vanr/contract";
import * as UI from "@vanr/ui";
import { useState } from "react";
import { useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { type DeskRuntimeForm, formOf, patchOf, problemsOf } from "./deskRuntime.ts";
import { FaqPreview } from "./FaqPreview.tsx";
import { GrantEditor } from "./GrantEditor.tsx";
import { PersonaEditor } from "./PersonaEditor.tsx";
import { RuntimeTuning } from "./RuntimeTuning.tsx";
import { SectorBinding } from "./SectorBinding.tsx";

type FieldError = `deskRuntime.error.${"sectorId" | "intakeProcessId" | "outboundPersona" | "deskConfig"}`;

function fieldErrorKey(err: unknown): FieldError | null {
  if (!isApiError(err) || err.code !== "invalid_request") return null;
  const field = err.params?.field;
  if (field === "sectorId") return "deskRuntime.error.sectorId";
  if (field === "intakeProcessId") return "deskRuntime.error.intakeProcessId";
  if (field === "outboundPersona") return "deskRuntime.error.outboundPersona";
  if (field === "deskConfig") return "deskRuntime.error.deskConfig";
  return null;
}

/** The customer-service runtime of one bridge: its sector, voice, FAQ, grants and tools. */
export function DeskRuntimeDialog({
  workspaceId,
  bridge,
  onClose,
}: {
  workspaceId: string;
  bridge: T.DeskBridge;
  onClose: () => void;
}) {
  const t = useMessages("desk");
  const common = useMessages("common");
  const describe = useErrorMessage("desk");
  const toast = UI.useToast();
  const [f, setF] = useState<DeskRuntimeForm>(() => formOf(bridge));
  const set = (patch: Partial<DeskRuntimeForm>) => setF((cur) => ({ ...cur, ...patch }));
  const update = useApiMutation("updateDeskBridge", {
    invalidates: () => [{ method: "listDeskBridges" as const, args: { workspaceId } }],
    gcTime: 0,
  });
  const problems = problemsOf(f);
  const busy = update.isPending;

  const submit = () => {
    if (busy || problems.length > 0) return;
    const body = patchOf(bridge, f);
    if (Object.keys(body).length === 0) {
      onClose();
      return;
    }
    void update.mutateAsync({ workspaceId, bridgeId: bridge.id, body }).then(
      () => {
        toast.push({ tone: "success", title: t("deskRuntime.saved") });
        onClose();
      },
      (err: unknown) => {
        const key = fieldErrorKey(err);
        toast.push({ tone: "danger", title: key ? t(key) : describe(err) });
      },
    );
  };

  return (
    <UI.Dialog
      open
      onOpenChange={(o) => {
        if (!o && !busy) onClose();
      }}
    >
      <UI.DialogContent
        size="lg"
        title={t("deskRuntime.title", { label: bridge.label })}
        description={t("deskRuntime.lead")}
        closeLabel={common("action.close")}
        footer={
          <>
            <UI.Button variant="secondary" disabled={busy} onClick={onClose}>
              {common("action.cancel")}
            </UI.Button>
            <UI.Button variant="primary" loading={busy} disabled={problems.length > 0} onClick={submit}>
              {t("deskRuntime.save")}
            </UI.Button>
          </>
        }
      >
        <form
          className="desk-grid desk-runtime"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <SectorBinding
            workspaceId={workspaceId}
            sectorId={f.sectorId}
            intakeProcessId={f.intakeProcessId}
            onChange={set}
          />
          <FaqPreview workspaceId={workspaceId} sectorId={f.sectorId} />
          <PersonaEditor persona={f.persona} onChange={(persona) => set({ persona })} />
          <GrantEditor
            workspaceId={workspaceId}
            bases={f.bases}
            calendarIds={f.calendarIds}
            onBasesChange={(bases) => set({ bases })}
            onCalendarsChange={(calendarIds) => set({ calendarIds })}
          />
          <RuntimeTuning
            debounceMs={f.debounceMs}
            tools={f.tools}
            has={{
              bases: f.bases.length > 0,
              calendars: f.calendarIds.length > 0,
              intake: f.intakeProcessId !== null,
            }}
            onDebounceChange={(debounceMs) => set({ debounceMs })}
            onToolsChange={(tools) => set({ tools })}
          />
        </form>
      </UI.DialogContent>
    </UI.Dialog>
  );
}
